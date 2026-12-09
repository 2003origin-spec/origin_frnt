import { Redis } from "@upstash/redis";
import { NextResponse } from "next/server";

import { isFeatureEnabled } from "@/lib/feature-flags";
import { getRequestId, REQUEST_ID_HEADER } from "@/lib/request-id";
import { requiredEnvHealth, requiredEnvStatus } from "@/lib/required-env";
import { getOgcodePostgresPool } from "@/server/postgres";
import { getUserPostgresPool } from "@/server/user-postgres";

type ComponentState = "ok" | "down" | "skipped";

type ComponentHealth = {
  status: ComponentState;
  latencyMs?: number;
  detail?: string;
  missing?: string[];
};

const SERVICE_TIMEOUT_MS = 1800;

function isHostedProduction(): boolean {
  return (
    process.env.VERCEL_ENV === "production" ||
    Boolean(process.env.RENDER_SERVICE_ID) ||
    process.env.RAILWAY_ENVIRONMENT === "production" ||
    Boolean(process.env.FLY_APP_NAME) ||
    process.env.ORIGIN_DEPLOYMENT_ENV === "production"
  );
}

function serviceHeaders(token?: string | null, requestId?: string): HeadersInit {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(requestId ? { [REQUEST_ID_HEADER]: requestId } : {}),
  };
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; latencyMs: number }> {
  const started = Date.now();
  const value = await fn();
  return { value, latencyMs: Date.now() - started };
}

async function pingService(
  url: string | undefined,
  input: { token?: string | null; requestId: string },
): Promise<ComponentHealth> {
  if (!url) {
    return { status: "skipped", detail: "not_configured" };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SERVICE_TIMEOUT_MS);
  try {
    const result = await timed(async () => {
      const response = await fetch(`${url.replace(/\/+$/, "")}/health`, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
        headers: serviceHeaders(input.token, input.requestId),
      });
      return response;
    });
    return {
      status: result.value.ok ? "ok" : "down",
      latencyMs: result.latencyMs,
      detail: result.value.ok ? undefined : `http_${result.value.status}`,
    };
  } catch (error) {
    return {
      status: "down",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function pingPostgres(name: "appPostgres" | "userPostgres"): Promise<ComponentHealth> {
  const pool = name === "appPostgres" ? getOgcodePostgresPool() : getUserPostgresPool();
  if (!pool) {
    return { status: "skipped", detail: "not_configured" };
  }

  try {
    const result = await timed(async () => {
      await pool.query("SELECT 1");
    });
    return { status: "ok", latencyMs: result.latencyMs };
  } catch (error) {
    return {
      status: "down",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function pingRedis(): Promise<ComponentHealth> {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) {
    return {
      status: isHostedProduction() ? "down" : "skipped",
      detail: "not_configured",
    };
  }

  try {
    const redis = new Redis({ url, token });
    const result = await timed(async () => {
      await redis.ping();
    });
    return { status: "ok", latencyMs: result.latencyMs };
  } catch (error) {
    return {
      status: "down",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Security audit 03/12/2026: this route is public and used to run six checks
 * (three Cloud Run services, two databases, Redis) on every hit, and replied
 * with raw error text and the names of missing env vars. Now:
 *   - the checks run at most once per 30 s per server (cached result);
 *   - the public reply carries only each component's ok/down/skipped status;
 *   - details (latency, error text, missing env names) need
 *     `Authorization: Bearer $HEALTH_DETAIL_TOKEN` (off when the env is unset).
 */
const HEALTH_CACHE_MS = 30_000;
let cachedHealth: { at: number; services: Record<string, ComponentHealth> } | null = null;

function wantsDetail(request: Request): boolean {
  const expected = process.env.HEALTH_DETAIL_TOKEN?.trim();
  if (!expected) return false;
  const given = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function publicView(services: Record<string, ComponentHealth>): Record<string, { status: ComponentState }> {
  return Object.fromEntries(Object.entries(services).map(([name, entry]) => [name, { status: entry.status }]));
}

export async function GET(request: Request) {
  const requestId = getRequestId(request.headers);
  const detail = wantsDetail(request);
  if (!detail && cachedHealth && Date.now() - cachedHealth.at < HEALTH_CACHE_MS) {
    return healthResponse(cachedHealth.services, requestId, false);
  }
  const [grader, analytics, originAi, appPostgres, userPostgres, redis] = await Promise.all([
    pingService(process.env.GRADER_SERVICE_URL, {
      token: process.env.GRADER_SERVICE_TOKEN,
      requestId,
    }),
    pingService(process.env.ANALYTICS_SERVICE_URL, {
      token: process.env.ANALYTICS_SERVICE_TOKEN,
      requestId,
    }),
    pingService(process.env.ORIGIN_AI_SERVICE_URL, {
      token: process.env.ORIGIN_AI_SERVICE_TOKEN,
      requestId,
    }),
    pingPostgres("appPostgres"),
    pingPostgres("userPostgres"),
    pingRedis(),
  ]);

  // Missing required env on hosted production → "down" → 503 with the names,
  // so the deploy check / uptime monitor catches it (register() only logs).
  const env: ComponentHealth = requiredEnvHealth(
    requiredEnvStatus(process.env, {
      cbtModule: isFeatureEnabled("cbtModule"),
      originNow: isFeatureEnabled("originNow"),
      contest: isFeatureEnabled("contest"),
      studyMusic: isFeatureEnabled("studyMusic"),
    }),
  );

  const services = {
    frontend: { status: "ok" as const },
    env,
    grader,
    analytics,
    originAi,
    appPostgres,
    userPostgres,
    redis,
  };
  cachedHealth = { at: Date.now(), services };
  return healthResponse(services, requestId, detail);
}

function healthResponse(services: Record<string, ComponentHealth>, requestId: string, detail: boolean) {
  const isHealthy = Object.values(services).every((entry) => entry.status === "ok" || entry.status === "skipped");

  return NextResponse.json(
    {
      status: isHealthy ? "ok" : "down",
      requestId,
      services: detail ? services : publicView(services),
      checkedAt: new Date(cachedHealth?.at ?? Date.now()).toISOString(),
    },
    {
      status: isHealthy ? 200 : 503,
      headers: { [REQUEST_ID_HEADER]: requestId },
    },
  );
}
