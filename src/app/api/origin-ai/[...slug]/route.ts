import type { NextRequest } from "next/server";
import { z } from "zod";

import { requireUserFromRequest } from "@/server/auth";
import { renderStudyModeKey } from "@/server/study-scope";
import type { StudyMode } from "@/lib/study-mode";
import {
  commitOriginAiVoiceTurn,
  getOriginAiSnapshot,
  getOriginAiVoiceBootstrap,
  respondOriginAiVoiceTurn,
  speakOriginAiVoiceText,
  sendOriginAiMessage,
  serializeThread,
  createThread,
  deleteThread,
  listThreads,
  planOriginAiRuntimeWrite,
  updateThread,
  type OriginAiPageContextInput,
} from "@/server/origin-ai";
import {
  badRequest,
  created,
  forbidden,
  getSlugSegments,
  noContent,
  notFound,
  ok,
  parseJsonBody,
  serviceUnavailable,
  unauthorized,
} from "@/server/http";
import { ScopedWritePlan, withStoreAsyncScoped, type StoredUser } from "@/server/store";
import { dbUpdateUsageMetrics } from "@/server/db-users";
import { findLocalThreadSubject } from "@/server/origin-ai-thread-subject";
import { prepareExplain } from "@/server/lessons/explain-proxy";
import {
  gatesThenRateLimit,
  isChapterCatalogFresh,
  isUsableChapterPayload,
  runAfterResponse,
  usageLimitExceeded,
} from "@/server/origin-ai-route-gates";
import {
  getCachedChapters,
  isOriginAiChapterSubject,
  upsertCachedChapters,
} from "@/server/catalog-cache";
import { getRequestId, REQUEST_ID_HEADER } from "@/lib/request-id";
import {
  classifyProxyError,
  createUsageRecordingTransform,
  dailyBudgetRefusalResponse,
  isUpstreamDailyBudgetRefusal,
  proxyFailureResponse,
  proxyTimeoutResponse,
} from "@/server/origin-ai-proxy-utils";

/** The mode to advertise to the Python service. Constant when the flag is off. */
async function studyModeForUser(user: StoredUser) {
  return renderStudyModeKey(user);
}

import { aiLimiter, voiceLimiter, generalLimiter, checkRateLimit } from "@/lib/rate-limit";
import { readRequiredServiceToken, ServiceAuthConfigurationError } from "@/server/service-auth";
import { mintOriginAiWsTicket } from "@/server/origin-ai-ws-ticket";
import { buildOriginAiServiceHeaders } from "@/server/origin-ai-proxy-headers";
import { getAuthContext, getAuthenticatedUser } from "@/server/authz";
import { isAuthServiceUnavailableError } from "@/server/auth-errors";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { getEntitledSubjects } from "@/server/entitlements";
import { requireAiFeature, type AiFeature } from "@/server/ai-access";

export const maxDuration = 120;

// Timeout for regular microservice proxy calls (ms)
const PROXY_TIMEOUT_MS = 30_000;
// TTS synthesis can take longer — give it 75 seconds
const PROXY_TTS_TIMEOUT_MS = 75_000;
// Image solve: vision extraction + embedding search + Gemini Pro generation
const PROXY_IMAGE_TIMEOUT_MS = 180_000;
// Streaming chat/voice can run longer than a single non-stream turn.
const PROXY_STREAM_TIMEOUT_MS = 180_000;

const ORIGIN_AI_SERVICE_URL = process.env.ORIGIN_AI_SERVICE_URL || "";

const sessionQuerySchema = z.object({
  pathname: z.string().optional(),
  pageKind: z.string().optional(),
  testId: z.string().optional(),
  questionId: z.string().optional(),
  questionAttempted: z.enum(["true", "false"]).optional(),
  questionSolved: z.enum(["true", "false"]).optional(),
});

const visibleQuestionSchema = z.object({
  id: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  chapter: z.string().nullable().optional(),
  concept: z.string().nullable().optional(),
  difficulty: z.string().nullable().optional(),
  subject: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  isSolved: z.boolean().optional(),
});

const pageContextSchema = z.object({
  pathname: z.string().optional(),
  pageKind: z.string().optional(),
  testId: z.string().optional(),
  questionId: z.string().optional(),
  questionTitle: z.string().nullable().optional(),
  questionHint: z.string().nullable().optional(),
  questionSolution: z.string().nullable().optional(),
  questionExplanation: z.string().nullable().optional(),
  questionSubject: z.string().nullable().optional(),
  questionChapter: z.string().nullable().optional(),
  questionConcept: z.string().nullable().optional(),
  questionDifficulty: z.string().nullable().optional(),
  questionAttempted: z.boolean().nullable().optional(),
  questionSolved: z.boolean().nullable().optional(),
  searchQuery: z.string().nullable().optional(),
  activeSubject: z.string().nullable().optional(),
  activeDifficulty: z.string().nullable().optional(),
  activeStatus: z.string().nullable().optional(),
  selectedChapters: z.array(z.string()).optional(),
  totalVisibleQuestions: z.number().int().nonnegative().nullable().optional(),
  visibleQuestions: z.array(visibleQuestionSchema).max(40).optional(),
});

const messageBodySchema = z.object({
  message: z.string().trim().min(1),
  pageContext: pageContextSchema.optional(),
  highlightedText: z.string().nullable().optional(),
  threadId: z.string().trim().min(1).nullable().optional(),
  // false = text only: the native app's chat never plays the per-sentence speech.
  speech: z.boolean().optional(),
});

const imageSolveBodySchema = z.object({
  imageData: z.string().trim().min(1),
  mimeType: z.string().trim().min(1).max(80),
  subject: z.string().trim().min(1).max(50).nullable().optional(),
  threadId: z.string().trim().min(1).nullable().optional(),
});

const createThreadBodySchema = z.object({
  title: z.string().trim().min(1).max(255).optional(),
  subject: z.string().trim().min(1).max(50).nullable().optional(),
});

const updateThreadBodySchema = z.object({
  title: z.string().trim().min(1).max(255).optional(),
  subject: z.string().trim().min(1).max(50).nullable().optional(),
});

const voiceBootstrapBodySchema = z.object({
  pageContext: pageContextSchema.optional(),
  browserSessionId: z.string().trim().min(1).optional(),
});

const voiceTurnBodySchema = z.object({
  userTranscript: z.string().trim().min(1),
  assistantTranscript: z.string().trim().min(1),
  liveSessionId: z.string().trim().nullable().optional(),
  responseId: z.string().trim().nullable().optional(),
  model: z.string().trim().nullable().optional(),
  transport: z.literal("gemini_live").optional(),
  interrupted: z.boolean().optional(),
  completionReason: z.enum(["turn_complete", "interrupted", "manual_stop", "unknown"]).optional(),
  assistantAudioChunkCount: z.number().int().nonnegative().optional(),
  assistantTranscriptChunkCount: z.number().int().nonnegative().optional(),
  assistantTextPartChunkCount: z.number().int().nonnegative().optional(),
  hadOutputTranscript: z.boolean().optional(),
  pageContext: pageContextSchema.optional(),
});

const voiceRespondBodySchema = z.object({
  audioData: z.string().trim().min(1),
  mimeType: z.string().trim().min(1),
  voiceName: z.string().trim().nullable().optional(),
  pageContext: pageContextSchema.optional(),
  highlightedText: z.string().nullable().optional(),
});

const voiceSpeakBodySchema = z.object({
  text: z.string().trim().min(1),
  voiceName: z.string().trim().nullable().optional(),
});

const doubtSolverSpeakSummaryBodySchema = z.object({
  text: z.string().trim().min(1).max(10000),
  languageCode: z.enum(["en-IN", "hi-IN"]),
});

const voiceRomanizeBodySchema = z.object({
  text: z.string().trim().min(1).max(2000),
});

const voiceUsageBodySchema = z.object({
  voiceMinutes: z.number().finite().min(0).max(120),
  tokens: z.number().int().min(0).max(1_000_000).optional(),
});

type PageContextLike = Partial<z.infer<typeof pageContextSchema>> & {
  questionAttempted?: boolean | "true" | "false" | null;
  questionSolved?: boolean | "true" | "false" | null;
};

type RouteContext = {
  params: Promise<{ slug?: string[] }>;
};

async function resolveSlug(context: RouteContext): Promise<string[]> {
  const params = await context.params;
  return getSlugSegments(params);
}

function toBooleanFlag(value: boolean | "true" | "false" | null | undefined): boolean | null {
  if (value === true || value === "true") {
    return true;
  }
  if (value === false || value === "false") {
    return false;
  }
  return null;
}

function toPageContext(input?: PageContextLike): OriginAiPageContextInput {
  return {
    pathname: input?.pathname ?? null,
    pageKind: (input?.pageKind as OriginAiPageContextInput["pageKind"]) ?? null,
    testId: input?.testId ?? null,
    questionId: input?.questionId ?? null,
    questionTitle: input?.questionTitle ?? null,
    questionHint: input?.questionHint ?? null,
    questionSolution: input?.questionSolution ?? null,
    questionExplanation: input?.questionExplanation ?? null,
    questionSubject: input?.questionSubject ?? null,
    questionChapter: input?.questionChapter ?? null,
    questionConcept: input?.questionConcept ?? null,
    questionDifficulty: input?.questionDifficulty ?? null,
    questionAttempted: toBooleanFlag(input?.questionAttempted),
    questionSolved: toBooleanFlag(input?.questionSolved),
    searchQuery: input?.searchQuery ?? null,
    activeSubject: input?.activeSubject ?? null,
    activeDifficulty: input?.activeDifficulty ?? null,
    activeStatus: input?.activeStatus ?? null,
    selectedChapters: input?.selectedChapters ?? null,
    totalVisibleQuestions: input?.totalVisibleQuestions ?? null,
    visibleQuestions: input?.visibleQuestions ?? null,
  };
}

/* --------------------------------------------------------------------------
 * Proxy helper: forwards requests to the Ori Python microservice
 * when ORIGIN_AI_SERVICE_URL is configured. Falls back to the in-app
 * TypeScript implementation otherwise.
 * ----------------------------------------------------------------------- */

/**
 * Header allowlist lives in src/server/origin-ai-proxy-headers.ts (pure, unit
 * tested): only `x-origin-ai-session-id` and `accept-language` cross the proxy;
 * the client's Authorization/Cookie never do, and the service bearer is set
 * last so nothing can override it (bug U3).
 */
function serviceHeaders(
  request: NextRequest,
  user: StoredUser,
  serviceToken: string,
  requestId: string,
  studyMode: StudyMode,
  extra: Record<string, string> = {},
): Headers {
  return buildOriginAiServiceHeaders(request.headers, user, serviceToken, requestId, studyMode, extra);
}

async function proxyToMicroservice(
  method: string,
  path: string,
  body: unknown,
  request: NextRequest,
  user: StoredUser,
): Promise<Response | null> {
  if (!ORIGIN_AI_SERVICE_URL) {
    return null; // fallback to in-app implementation
  }

  const requestId = getRequestId(request.headers);
  let serviceToken: string;
  try {
    serviceToken = readRequiredServiceToken("ORIGIN_AI_SERVICE_TOKEN");
  } catch (error) {
    const message = error instanceof ServiceAuthConfigurationError
      ? error.message
      : "Ori service token is not configured.";
    console.error("[origin-ai proxy] service token missing", { requestId, path });
    return new Response(JSON.stringify({ detail: message, requestId }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }

  const isTts = path.includes('/voice/speak');
  const isImageSolve = path.includes('/image-solve');
  const isMessage = path.includes('/chat/message');
  const isStream = path.includes('/stream');
  const timeoutMs = isStream
    ? PROXY_STREAM_TIMEOUT_MS
    : isTts
      ? PROXY_TTS_TIMEOUT_MS
      : (isImageSolve || isMessage)
        ? PROXY_IMAGE_TIMEOUT_MS
        : PROXY_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  // Resolved once per request (memoised in resolveStudyMode) rather than inline
  // in the header object, which cannot await.
  const studyMode = await studyModeForUser(user);

  try {
    const resp = await fetch(`${ORIGIN_AI_SERVICE_URL}${path}`, {
      method,
      cache: "no-store",
      signal: controller.signal,
      headers: serviceHeaders(request, user, serviceToken, requestId, studyMode),
      body: body ? JSON.stringify(body) : undefined,
    });

    // 204 No Content (e.g. DELETE) and 304 carry no body — don't try to parse.
    if (resp.status === 204 || resp.status === 304) {
      return new Response(null, { status: resp.status });
    }

    const contentType = resp.headers.get("Content-Type") ?? resp.headers.get("content-type") ?? "";
    const text = await resp.text();
    let data: unknown = null;

    if (text) {
      const looksJson = contentType.includes("application/json")
        || text.trim().startsWith("{")
        || text.trim().startsWith("[");

      if (looksJson) {
        try {
          data = JSON.parse(text);
        } catch (parseError) {
          console.error("[origin-ai proxy] failed to parse upstream JSON", {
            path,
            status: resp.status,
            contentType,
            preview: text.slice(0, 240),
            parseError,
          });
        }
      }

      if (data === null) {
        data = resp.ok
          ? { raw: text }
          : {
              error: text.trim() || `Ori service error (${resp.status})`,
              upstreamStatus: resp.status,
            };
      }
    }

    // The Python service enforces its own daily token budget (HTTP 429);
    // surface it in the same shape as the in-app quota check so the client
    // shows the same message.
    if (isUpstreamDailyBudgetRefusal(resp.status, data)) {
      return dailyBudgetRefusalResponse();
    }

    return new Response(JSON.stringify(data ?? {}), {
      status: resp.status,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    // A timeout is NOT "service down": the Python side has usually already
    // generated, billed and persisted the answer. Returning null here used to
    // route the turn to the legacy in-app path, which stored a different
    // reply and never charged the tokens. Only a connection-level failure
    // (nothing listening / DNS) falls back.
    const kind = classifyProxyError(err);
    if (kind === "timeout") {
      console.error("[origin-ai proxy] microservice call timed out", {
        requestId,
        timeoutMs,
        path,
      });
      return proxyTimeoutResponse(requestId);
    }
    if (kind === "connection") {
      console.error("[origin-ai proxy] microservice unreachable, falling back:", {
        requestId,
        error: err instanceof Error ? err.message : String(err),
        path,
      });
      return null; // fallback to in-app implementation
    }
    console.error("[origin-ai proxy] microservice call failed:", {
      requestId,
      error: err instanceof Error ? err.message : String(err),
      path,
    });
    return proxyFailureResponse(requestId);
  } finally {
    clearTimeout(timeoutId);
  }
}

async function proxyToMicroserviceStream(
  method: string,
  path: string,
  body: unknown,
  request: NextRequest,
  user: StoredUser,
  usageOptions: { voiceText?: string | null; voiceMinutes?: number | null } = {},
): Promise<Response | null> {
  if (!ORIGIN_AI_SERVICE_URL) {
    return null;
  }

  const requestId = getRequestId(request.headers);
  let serviceToken: string;
  try {
    serviceToken = readRequiredServiceToken("ORIGIN_AI_SERVICE_TOKEN");
  } catch (error) {
    const message =
      error instanceof ServiceAuthConfigurationError
        ? error.message
        : "Ori service token is not configured.";
    console.error("[origin-ai proxy] service token missing", { requestId, path });
    return new Response(JSON.stringify({ detail: message, requestId }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PROXY_STREAM_TIMEOUT_MS);

  const studyMode = await studyModeForUser(user);

  try {
    const resp = await fetch(`${ORIGIN_AI_SERVICE_URL}${path}`, {
      method,
      cache: "no-store",
      signal: controller.signal,
      headers: serviceHeaders(request, user, serviceToken, requestId, studyMode, {
        Accept: "text/event-stream",
      }),
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!resp.ok || !resp.body) {
      clearTimeout(timeoutId);
      const text = await resp.text().catch(() => "");
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { error: text.trim() || `Ori service error (${resp.status})` };
        }
      }
      if (isUpstreamDailyBudgetRefusal(resp.status, data)) {
        return dailyBudgetRefusalResponse();
      }
      return new Response(JSON.stringify(data ?? { error: `Ori service error (${resp.status})` }), {
        status: resp.status,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Usage is debited from the `final` frame on flush() AND cancel(): a
    // client that disconnects after the last text delta has still consumed
    // the full (already billed, already persisted) generation.
    const responseStream = resp.body.pipeThrough(
      createUsageRecordingTransform({
        onSettle: () => clearTimeout(timeoutId),
        onFinal: async (finalPayload) => {
          await recordOriginAiProxyUsage(user.id, finalPayload, {
            voiceText: usageOptions.voiceText ?? extractVoiceText(finalPayload),
            voiceMinutes: usageOptions.voiceMinutes,
          });
        },
      }),
    );

    return new Response(responseStream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        [REQUEST_ID_HEADER]: requestId,
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const kind = classifyProxyError(err);
    if (kind === "timeout") {
      console.error("[origin-ai proxy] microservice stream timed out", {
        requestId,
        timeoutMs: PROXY_STREAM_TIMEOUT_MS,
        path,
      });
      return proxyTimeoutResponse(requestId);
    }
    if (kind === "connection") {
      console.error("[origin-ai proxy] microservice stream unreachable:", {
        requestId,
        error: err instanceof Error ? err.message : String(err),
        path,
      });
      return null;
    }
    console.error("[origin-ai proxy] microservice stream failed:", {
      requestId,
      error: err instanceof Error ? err.message : String(err),
      path,
    });
    return proxyFailureResponse(requestId);
  }
}

// Store access in this route is SCOPED (bug-hunt 10 / N3): the old
// withStoreAsync re-wrote every app.* table from one instance's snapshot on
// EVERY Ori request, erasing concurrent writes made by other instances. Reads
// pass `null` (fresh snapshot, nothing persisted); writes name only the acting
// user's Ori collections.
//
// The proxy paths need only the caller's own user row, so they no longer
// hydrate the store at all: resolveProxyUser was a forced full-store read (every
// user, every live session, 18 app.* tables) behind the process-wide store
// mutex on EVERY Ori request. getAuthenticatedUser is one PK lookup with the
// same token-version check plus the account-status check. It is memoised per
// request so the handlers can start it alongside the pre-proxy gates and every
// branch still awaits the same single lookup. A DB failure throws
// AuthServiceUnavailableError, which withAuthOutageGuard maps to a 503.
const proxyUserByRequest = new WeakMap<Request, Promise<StoredUser | null>>();

function resolveProxyUser(request: NextRequest): Promise<StoredUser | null> {
  let pending = proxyUserByRequest.get(request);
  if (!pending) {
    pending = getAuthenticatedUser(request);
    // A prefetched lookup is never awaited when a gate refuses first; mark the
    // rejection handled so it cannot surface as an unhandled rejection.
    pending.catch(() => undefined);
    proxyUserByRequest.set(request, pending);
  }
  return pending;
}

/** Starts the user lookup early on the proxy paths (it runs alongside the gates). */
function prefetchProxyUser(request: NextRequest): void {
  if (ORIGIN_AI_SERVICE_URL) {
    void resolveProxyUser(request);
  }
}

type RouteHandler = (request: NextRequest, context: RouteContext) => Promise<Response>;

/** An auth-DB outage is a 503 (retry), never a 401 that signs the student out. */
function withAuthOutageGuard(handler: RouteHandler): RouteHandler {
  return async (request, context) => {
    try {
      return await handler(request, context);
    } catch (error) {
      if (isAuthServiceUnavailableError(error)) {
        return serviceUnavailable(error.message);
      }
      throw error;
    }
  };
}

/**
 * Ori + AI Explainer are global-unlock premium features (Phase 1.4): a
 * student who owns ANY subject gets full access. This is the single BFF
 * chokepoint — a free student is refused here before any proxy / in-app
 * fallback runs. No-op when the feature is dark or the caller is not a student.
 */
async function enforceOriginAiPremium(request: NextRequest): Promise<Response | null> {
  if (!isFeatureEnabled("premiumSubscriptions")) return null;
  const ctx = await getAuthContext(request);
  if (!ctx || ctx.role !== "student") return null;
  const entitled = await getEntitledSubjects(ctx.userId);
  if (entitled.length === 0) {
    return forbidden("Ori is a premium feature. Subscribe to any subject to unlock it.");
  }
  return null;
}

function userIdentifier(request: NextRequest): string {
  return (
    request.headers.get("x-origin-user-id") ??
    request.cookies.get("origin_access_token")?.value ??
    request.headers.get("authorization")?.replace("Bearer ", "") ??
    request.headers.get("x-forwarded-for") ??
    "unknown"
  );
}

function estimateVoiceMinutes(text: string | null | undefined): number {
  const words = String(text ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  if (words === 0) {
    return 0;
  }
  return Math.max(1, Math.ceil(words / 2.5)) / 60;
}

function extractProxyTokens(payload: unknown): number {
  if (!payload || typeof payload !== "object") {
    return 0;
  }
  const record = payload as Record<string, unknown>;
  const value = record.tokens_used ?? record.tokensUsed;
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

function extractVoiceText(payload: unknown, fallback?: string | null): string {
  if (!payload || typeof payload !== "object") {
    return fallback ?? "";
  }
  const record = payload as Record<string, unknown>;
  const value = record.answer ?? record.fallbackText ?? record.fallback_text ?? fallback ?? "";
  return typeof value === "string" ? value : "";
}

// Read-only: the counters come from the user row resolveProxyUser just loaded
// (same UTC-midnight reset rule as dbUpdateUsageMetrics). This used to be a
// zero-increment dbUpdateUsageMetrics — three sequential writes on
// origin_users / origin_user_daily_usage before every question. The reset and
// the yesterday snapshot are still written by recordOriginAiProxyUsage after a
// real answer, and origin-ai enforces its own daily token budget as well.
function checkOriginAiUsageLimit(
  user: StoredUser,
  input: { voice?: boolean; pageKind?: string | null } = {},
): Response | null {
  const exceeded = usageLimitExceeded(user, input);
  if (exceeded === "tokens") {
    return forbidden("You've reached your daily AI usage limit (200k tokens). Please try again tomorrow.");
  }
  if (exceeded === "voice") {
    return forbidden("You've reached your daily voice limit (10 minutes). Please try again tomorrow.");
  }
  return null;
}

async function recordOriginAiProxyUsage(
  userId: string,
  payload: unknown,
  input: { voiceText?: string | null; voiceMinutes?: number | null } = {},
): Promise<void> {
  const tokens = extractProxyTokens(payload);
  const voiceMinutes = input.voiceMinutes ?? (input.voiceText !== undefined ? estimateVoiceMinutes(input.voiceText) : 0);
  if (tokens > 0 || voiceMinutes > 0) {
    await dbUpdateUsageMetrics(userId, { tokens, voiceMinutes });
  }
}

async function proxyJsonResponse(proxyResp: Response): Promise<unknown> {
  return proxyResp.json().catch(() => null);
}

// AI Feature Toggle epic — which toggle feature does this request draw on?
// Doubt-Solver traffic carries pageKind=doubt_solver (query) or lives under
// /origin-ai/doubt-solver/*; everything else is Ori chat. In v1 both toggles
// move in lockstep, so this only shapes the 403 `feature` field and which
// client surface reacts (doc 04 §2.1).
function featureForAiRequest(request: NextRequest, slug: string[] = []): AiFeature {
  const pageKind =
    request.nextUrl.searchParams.get("pageKind") ??
    request.nextUrl.searchParams.get("page_kind");
  // Board answers (/origin-ai/explain/*) are the AI Explainer drawing on the board.
  if (pageKind === "doubt_solver" || slug[0] === "doubt-solver" || slug[0] === "explain") {
    return "aiExplainer";
  }
  return "originAi";
}

// GET routes that draw on the general rate limit (anything else is a 404).
function isRateLimitedGetRoute(slug: string[]): boolean {
  if (slug.length === 1) return slug[0] === "chapters" || slug[0] === "threads" || slug[0] === "session";
  return slug.length === 2 && slug[0] === "threads";
}

async function handleGET(request: NextRequest, context: RouteContext) {
  const slug = await resolveSlug(context);

  // The AI toggle and premium checks are independent reads (Redis /
  // Postgres), so they run together, with the caller's user lookup alongside
  // (only for routes that exist; anything else is a 404 and never needs it).
  // The first refusal in the old order still wins, the rate limit is taken
  // only after both pass, and nothing is proxied until all of them pass.
  const knownRoute = isRateLimitedGetRoute(slug);
  if (knownRoute) prefetchProxyUser(request);
  const gateRefusal = await gatesThenRateLimit(
    [requireAiFeature(request, featureForAiRequest(request, slug)), enforceOriginAiPremium(request)],
    knownRoute ? () => checkRateLimit(generalLimiter, userIdentifier(request)) : null,
  );
  if (gateRefusal) return gateRefusal;

  // GET /origin-ai/chapters?subject=math — list NCERT chapters for a subject
  if (slug.length === 1 && slug[0] === "chapters") {
    const subject = request.nextUrl.searchParams.get("subject");
    if (!isOriginAiChapterSubject(subject)) {
      return badRequest("Invalid subject. Must be one of: math, phy, chem, bio");
    }

    // Cache first: the catalog is effectively static, so a fresh cached copy
    // (read alongside the user lookup) is served without a Cloud Run call. On
    // a miss or a stale copy the microservice answers and the cache is
    // rewritten after the response, not before it.
    let cached: Awaited<ReturnType<typeof getCachedChapters>> | undefined;
    if (ORIGIN_AI_SERVICE_URL) {
      const [proxyUser, cachedRow] = await Promise.all([
        resolveProxyUser(request),
        getCachedChapters(subject).catch((error) => {
          console.error("[origin-ai] chapter cache read failed", error instanceof Error ? error.message : error);
          return null;
        }),
      ]);
      if (!proxyUser) return unauthorized();
      cached = cachedRow;
      if (cached && isChapterCatalogFresh(cached)) {
        return ok(cached.payload, {
          headers: {
            "X-Origin-AI-Catalog-Cache": "hit",
            "X-Origin-AI-Catalog-Fetched-At": cached.fetchedAt,
          },
        });
      }

      const proxyResp = await proxyToMicroservice(
        "GET",
        `/api/v1/chapters?subject=${encodeURIComponent(subject)}`,
        null,
        request,
        proxyUser,
      );
      if (proxyResp) {
        const data = await proxyResp.json().catch(() => null);
        if (proxyResp.ok) {
          if (isUsableChapterPayload(data)) {
            runAfterResponse(() => upsertCachedChapters(subject, data), "chapter cache write");
          }
          return ok(data ?? {}, { headers: { "X-Origin-AI-Catalog-Cache": "refresh" } });
        }

        if (cached) {
          return ok(cached.payload, {
            headers: {
              "X-Origin-AI-Catalog-Cache": "stale",
              "X-Origin-AI-Catalog-Fetched-At": cached.fetchedAt,
            },
          });
        }

        return new Response(JSON.stringify(data ?? { detail: "Ori chapter listing failed." }), {
          status: proxyResp.status,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (cached === undefined) {
      cached = await getCachedChapters(subject);
    }
    if (cached) {
      return ok(cached.payload, {
        headers: {
          "X-Origin-AI-Catalog-Cache": "stale",
          "X-Origin-AI-Catalog-Fetched-At": cached.fetchedAt,
        },
      });
    }

    return badRequest("Chapter listing requires the Ori microservice and no cached catalog is available.");
  }

  // GET /origin-ai/threads — list named Doubt Solver threads for the user.
  // When ORIGIN_AI_SERVICE_URL is set, threads live in Neon (origin_ai.sessions
  // rows with thread_id IS NOT NULL); otherwise we serve from the local store.
  if (slug.length === 1 && slug[0] === "threads") {
    if (ORIGIN_AI_SERVICE_URL) {
      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) return unauthorized();
      const proxyResp = await proxyToMicroservice("GET", "/api/v1/chat/threads", null, request, proxyUser);
      if (proxyResp) return proxyResp;
    }

    const result = await withStoreAsyncScoped(async (store) => {
      const user = await requireUserFromRequest(store, request);
      if (!user) return { status: "unauthorized" as const };
      return { status: "ok" as const, threads: listThreads(store, user.id).map(serializeThread) };
    }, null);

    if (result.status === "unauthorized") return unauthorized();
    return ok({ threads: result.threads });
  }

  // GET /origin-ai/threads/:threadId — fetch a single thread's full snapshot (messages + metadata).
  if (slug.length === 2 && slug[0] === "threads") {
    if (ORIGIN_AI_SERVICE_URL) {
      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) return unauthorized();
      const proxyResp = await proxyToMicroservice(
        "GET",
        `/api/v1/chat/threads/${encodeURIComponent(slug[1])}`,
        null,
        request,
        proxyUser,
      );
      if (proxyResp) return proxyResp;
    }

    // getOriginAiSnapshot prepares the Ori runtime, which mutates this user's
    // profile memory, session and reminder set.
    const plan = new ScopedWritePlan();
    const result = await withStoreAsyncScoped(async (store) => {
      const user = await requireUserFromRequest(store, request);
      if (!user) return { status: "unauthorized" as const };
      const snapshot = await getOriginAiSnapshot(store, user, request, toPageContext({}), slug[1]);
      planOriginAiRuntimeWrite(plan, user.id);
      return { status: "ok" as const, snapshot };
    }, plan.toPersist);

    if (result.status === "unauthorized") return unauthorized();
    return ok(result.snapshot);
  }

  if (slug.length !== 1 || slug[0] !== "session") {
    return notFound();
  }

  const parsedQuery = sessionQuerySchema.safeParse({
    pathname: request.nextUrl.searchParams.get("pathname") ?? undefined,
    pageKind: request.nextUrl.searchParams.get("pageKind") ?? undefined,
    testId: request.nextUrl.searchParams.get("testId") ?? undefined,
    questionId: request.nextUrl.searchParams.get("questionId") ?? undefined,
    questionAttempted: request.nextUrl.searchParams.get("questionAttempted") ?? undefined,
    questionSolved: request.nextUrl.searchParams.get("questionSolved") ?? undefined,
  });

  if (!parsedQuery.success) {
    return badRequest("Invalid Ori page context.");
  }

  const proxyUser = await resolveProxyUser(request);
  if (ORIGIN_AI_SERVICE_URL) {
    if (!proxyUser) {
      return unauthorized();
    }
    const proxyResp = await proxyToMicroservice(
      "GET",
      `/api/v1/chat/session?browserSessionId=${encodeURIComponent(request.headers.get("X-Origin-AI-Session-Id") || "")}&pageKind=${encodeURIComponent(parsedQuery.data.pageKind || "unknown")}${parsedQuery.data.questionId ? `&questionId=${encodeURIComponent(parsedQuery.data.questionId)}` : ""}${parsedQuery.data.questionAttempted ? `&questionAttempted=${parsedQuery.data.questionAttempted}` : ""}${parsedQuery.data.questionSolved ? `&questionSolved=${parsedQuery.data.questionSolved}` : ""}`,
      null,
      request,
      proxyUser,
    );
    if (proxyResp) return proxyResp;
  }

  // Fallback to in-app implementation
  const sessionPlan = new ScopedWritePlan();
  const result = await withStoreAsyncScoped(async (store) => {
    const user = await requireUserFromRequest(store, request);
    if (!user) {
      return { status: "unauthorized" as const };
    }
    const snapshot = await getOriginAiSnapshot(
      store,
      user,
      request,
      toPageContext({
        ...parsedQuery.data,
        questionAttempted: toBooleanFlag(parsedQuery.data.questionAttempted),
        questionSolved: toBooleanFlag(parsedQuery.data.questionSolved),
      }),
    );
    planOriginAiRuntimeWrite(sessionPlan, user.id);
    return { status: "ok" as const, snapshot };
  }, sessionPlan.toPersist);

  if (result.status === "unauthorized") {
    return unauthorized();
  }

  return ok(result.snapshot);
}

async function handlePOST(request: NextRequest, context: RouteContext) {
  const slug = await resolveSlug(context);

  const uid = userIdentifier(request);

  const isVoiceSessionStart = slug.length === 2 && slug[0] === "voice" && (slug[1] === "bootstrap" || slug[1] === "ws-ticket");
  const isMessage =
    (slug.length === 2 && slug[0] === "session" && slug[1] === "message") ||
    (slug.length === 2 && slug[0] === "explain");
  const limiter = isMessage ? aiLimiter : isVoiceSessionStart ? voiceLimiter : generalLimiter;

  // Same order as before (AI toggle, premium, then rate limit); see GET.
  prefetchProxyUser(request);
  const gateRefusal = await gatesThenRateLimit(
    [requireAiFeature(request, featureForAiRequest(request, slug)), enforceOriginAiPremium(request)],
    () => checkRateLimit(limiter, uid),
  );
  if (gateRefusal) return gateRefusal;

  // POST /origin-ai/voice/ws-ticket — mint a 60 s signed ticket the browser
  // appends to the origin-ai voice WebSocket URL (bug U2). Session-only: the
  // ticket carries the resolved user id, so there is nothing to take from the
  // body and no body is required.
  if (slug.length === 2 && slug[0] === "voice" && slug[1] === "ws-ticket") {
    const proxyUser = await resolveProxyUser(request);
    if (!proxyUser) return unauthorized();
    try {
      const minted = mintOriginAiWsTicket(proxyUser.id);
      return ok({ ticket: minted.ticket, expiresAt: minted.expiresAt });
    } catch (error) {
      const message = error instanceof ServiceAuthConfigurationError
        ? error.message
        : "Ori voice is not configured.";
      console.error("[origin-ai voice] ws-ticket mint failed", {
        requestId: getRequestId(request.headers),
        error: error instanceof Error ? error.message : String(error),
      });
      return new Response(JSON.stringify({ detail: message }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  // POST /origin-ai/threads — create a named thread (body { title?, subject? }).
  if (slug.length === 1 && slug[0] === "threads") {
    let body: unknown;
    try {
      body = await parseJsonBody(request);
    } catch {
      return badRequest("Invalid JSON payload.");
    }
    const parsed = createThreadBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return badRequest("Invalid thread payload.");
    }

    if (ORIGIN_AI_SERVICE_URL) {
      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) return unauthorized();
      const proxyResp = await proxyToMicroservice(
        "POST",
        "/api/v1/chat/threads",
        parsed.data,
        request,
        proxyUser,
      );
      if (proxyResp) {
        // Python returns the bare ThreadOut; the client expects { thread: … }.
        const data = await proxyResp.json().catch(() => null);
        return created({ thread: data ?? null });
      }
    }

    const plan = new ScopedWritePlan();
    const result = await withStoreAsyncScoped(async (store) => {
      const user = await requireUserFromRequest(store, request);
      if (!user) return { status: "unauthorized" as const };
      const browserSessionId = request.headers.get("X-Origin-AI-Session-Id") ?? `legacy-origin-ai-session-${user.id}`;
      const session = createThread(store, user.id, browserSessionId, {
        title: parsed.data.title,
        subject: parsed.data.subject ?? null,
      });
      plan.forUser(user.id).touch("originAiSessions");
      return { status: "created" as const, thread: serializeThread(session) };
    }, plan.toPersist);
    if (result.status === "unauthorized") return unauthorized();
    return created({ thread: result.thread });
  }

  // POST /origin-ai/transcribe — STT transcription
  if (slug.length === 1 && slug[0] === "transcribe") {
    if (ORIGIN_AI_SERVICE_URL) {
      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) return unauthorized();
      let body: unknown;
      try { body = await parseJsonBody(request); } catch { return badRequest("Invalid JSON."); }
      const proxyResp = await proxyToMicroservice("POST", "/api/v1/chat/transcribe", body, request, proxyUser);
      if (proxyResp) return proxyResp;
    }
    return badRequest("Transcription requires the Ori microservice.");
  }

  // POST /origin-ai/image-solve — Image problem solver
  if (slug.length === 1 && slug[0] === "image-solve") {
    if (ORIGIN_AI_SERVICE_URL) {
      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) return unauthorized();
      let body: unknown;
      try { body = await parseJsonBody(request); } catch { return badRequest("Invalid JSON."); }
      const parsedBody = imageSolveBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Valid image data, MIME type, and thread metadata are required.");
      }
      const quotaResponse = checkOriginAiUsageLimit(proxyUser, { pageKind: "doubt_solver" });
      if (quotaResponse) {
        return quotaResponse;
      }

      const enrichedPayload = {
        ...parsedBody.data,
        subject: parsedBody.data.subject ?? null,
      };
      const proxyResp = await proxyToMicroservice("POST", "/api/v1/chat/image-solve", enrichedPayload, request, proxyUser);
      if (proxyResp) {
        const data = await proxyJsonResponse(proxyResp);
        if (proxyResp.ok) {
          await recordOriginAiProxyUsage(proxyUser.id, data);
        }
        return new Response(JSON.stringify(data ?? {}), {
          status: proxyResp.status,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    return badRequest("Image solving requires the Ori microservice.");
  }

  try {
    const body = await parseJsonBody(request);

    // POST /origin-ai/explain/doubt | ask — a live answer drawn on the lesson board
    // (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4). The context is built here from stored
    // data (src/server/lessons/explain-context.ts); the browser sends only ids and a moment.
    if (slug.length === 2 && slug[0] === "explain" && (slug[1] === "doubt" || slug[1] === "ask")) {
      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) {
        return unauthorized();
      }
      const prepared = await prepareExplain(slug[1], body, { id: proxyUser.id, role: proxyUser.role });
      if (!prepared.ok) {
        return prepared.response;
      }
      const quotaResponse = checkOriginAiUsageLimit(proxyUser, { pageKind: "doubt_solver" });
      if (quotaResponse) {
        return quotaResponse;
      }
      if (!ORIGIN_AI_SERVICE_URL) {
        return new Response(
          JSON.stringify({ detail: "Board answers need the Ori service.", code: "service_unavailable" }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
      }
      // Typed board answers spend tokens only; spoken doubts are timed by the voice session itself.
      const proxyResp = await proxyToMicroserviceStream(
        "POST",
        "/api/v1/explain/stream",
        prepared.payload,
        request,
        proxyUser,
        { voiceMinutes: 0 },
      );
      if (proxyResp) {
        return proxyResp;
      }
      return new Response(
        JSON.stringify({ detail: "Ori could not be reached. Please try again.", code: "service_unavailable" }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      );
    }

    if (slug.length === 2 && slug[0] === "session" && slug[1] === "stream") {
      const parsedBody = messageBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Message is required.");
      }

      if (!ORIGIN_AI_SERVICE_URL) {
        return badRequest("Streaming requires the Ori microservice.");
      }

      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) {
        return unauthorized();
      }
      const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
        pageKind: parsedBody.data.pageContext?.pageKind ?? null,
      });
      if (quotaResponse) {
        return quotaResponse;
      }

      let threadSubject: string | null = null;
      if (parsedBody.data.threadId) {
        threadSubject = await findLocalThreadSubject(proxyUser.id, parsedBody.data.threadId);
      }
      const enrichedPayload = {
        ...parsedBody.data,
        subject: threadSubject ?? parsedBody.data.pageContext?.activeSubject ?? null,
        pageContext: {
          ...(parsedBody.data.pageContext ?? {}),
          ...(threadSubject && !parsedBody.data.pageContext?.activeSubject
            ? { activeSubject: threadSubject }
            : {}),
        },
      };

      const proxyResp = await proxyToMicroserviceStream(
        "POST",
        "/api/v1/chat/stream",
        enrichedPayload,
        request,
        proxyUser,
      );
      if (proxyResp) {
        return proxyResp;
      }
      return badRequest("Ori streaming is temporarily unavailable.");
    }

    if (slug.length === 2 && slug[0] === "doubt-solver" && slug[1] === "stream") {
      const parsedBody = messageBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Message is required.");
      }

      if (!ORIGIN_AI_SERVICE_URL) {
        return badRequest("Streaming requires the Ori microservice.");
      }

      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) {
        return unauthorized();
      }
      const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
        pageKind: "doubt_solver",
      });
      if (quotaResponse) {
        return quotaResponse;
      }

      let threadSubject: string | null = null;
      if (parsedBody.data.threadId) {
        threadSubject = await findLocalThreadSubject(proxyUser.id, parsedBody.data.threadId);
      }
      const enrichedPayload = {
        ...parsedBody.data,
        subject: threadSubject ?? parsedBody.data.pageContext?.activeSubject ?? null,
        pageContext: {
          ...(parsedBody.data.pageContext ?? {}),
          pageKind: "doubt_solver", // enforce Doubt Solver context
          ...(threadSubject && !parsedBody.data.pageContext?.activeSubject
            ? { activeSubject: threadSubject }
            : {}),
        },
      };

      const proxyResp = await proxyToMicroserviceStream(
        "POST",
        "/api/v1/chat/doubt-solver/stream",
        enrichedPayload,
        request,
        proxyUser,
      );
      if (proxyResp) {
        return proxyResp;
      }
      return badRequest("Doubt Solver streaming is temporarily unavailable.");
    }

    if (slug.length === 2 && slug[0] === "session" && slug[1] === "message") {
      const parsedBody = messageBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Message is required.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) {
          return unauthorized();
        }
        const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
          pageKind: parsedBody.data.pageContext?.pageKind ?? null,
        });
        if (quotaResponse) {
          return quotaResponse;
        }
        // Enrich the outbound payload with thread metadata the Python service
        // needs: thread_id (so it doesn't write into the floating-avatar
        // session) and subject (so subject_kb scopes its lookup correctly).
        // A thread created through the in-app fallback keeps its subject in
        // app.origin_ai_sessions, so it is read (one indexed query) first.
        let threadSubject: string | null = null;
        if (parsedBody.data.threadId) {
          threadSubject = await findLocalThreadSubject(proxyUser.id, parsedBody.data.threadId);
        }
        const enrichedPayload = {
          ...parsedBody.data,
          subject: threadSubject ?? parsedBody.data.pageContext?.activeSubject ?? null,
          pageContext: {
            ...(parsedBody.data.pageContext ?? {}),
            ...(threadSubject && !parsedBody.data.pageContext?.activeSubject
              ? { activeSubject: threadSubject }
              : {}),
          },
        };
        const proxyResp = await proxyToMicroservice("POST", "/api/v1/chat/message", enrichedPayload, request, proxyUser);
        if (proxyResp) {
          const data = await proxyJsonResponse(proxyResp);
          if (proxyResp.ok) {
            await recordOriginAiProxyUsage(proxyUser.id, data);
          }
          return new Response(JSON.stringify(data ?? {}), {
            status: proxyResp.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      // Fallback
      if (process.env.NODE_ENV !== "production") {
        console.warn("[origin-ai proxy] microservice unavailable; using in-app fallback");
      }
      // An error reply (empty message, daily limit) returns before the runtime is
      // touched, so only a delivered reply persists — runtime + check-in points.
      const plan = new ScopedWritePlan();
      const result = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          return { status: "unauthorized" as const };
        }

        const reply = await sendOriginAiMessage(
          store,
          user,
          request,
          parsedBody.data.message,
          toPageContext(parsedBody.data.pageContext),
          {
            userMetadata: { highlightedText: parsedBody.data.highlightedText },
            threadId: parsedBody.data.threadId ?? null,
          },
        );

        if ("error" in reply) {
          if (reply.error === "DAILY_TOKEN_LIMIT_EXCEEDED") {
            return { status: "forbidden" as const, error: "You've reached your daily AI usage limit (200k tokens). Please try again tomorrow." };
          }
          if (reply.error === "DAILY_VOICE_LIMIT_EXCEEDED") {
            return { status: "forbidden" as const, error: "You've reached your daily voice limit (10 minutes). Please try again tomorrow." };
          }
          return { status: "error" as const, error: reply.error };
        }

        planOriginAiRuntimeWrite(plan, user.id, { awardsPoints: true });
        return { status: "created" as const, reply };
      }, plan.toPersist);

      if (result.status === "unauthorized") {
        return unauthorized();
      }

      if (result.status === "forbidden") {
        return forbidden(result.error);
      }

      if (result.status === "error") {
        return badRequest(result.error, { error: result.error });
      }

      return created(result.reply);
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "bootstrap") {
      const parsedBody = voiceBootstrapBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Invalid voice bootstrap payload.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        // The Python side mints the LiveKit identity / hydrates memory for
        // whichever X-Origin-User-Id we forward, so this MUST be the real
        // session user — a placeholder pooled every student's voice memory
        // into one pseudo-user (finding N14).
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) return unauthorized();
        const proxyResp = await proxyToMicroservice("POST", "/api/v1/voice/bootstrap", parsedBody.data, request, proxyUser);
        if (proxyResp) return proxyResp;
      }

      // Fallback. The runtime is prepared (and mutated) before the live
      // bootstrap can fail, so it is persisted either way — as before.
      const plan = new ScopedWritePlan();
      const result = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          return { status: "unauthorized" as const };
        }

        const bootstrap = await getOriginAiVoiceBootstrap(
          store,
          user,
          request,
          toPageContext(parsedBody.data.pageContext),
        );
        planOriginAiRuntimeWrite(plan, user.id);

        if ("error" in bootstrap) {
          return { status: "error" as const, error: bootstrap.error };
        }

        return { status: "ok" as const, bootstrap };
      }, plan.toPersist);

      if (result.status === "unauthorized") {
        return unauthorized();
      }

      if (result.status === "error") {
        return badRequest(result.error, { error: result.error });
      }

      return ok(result.bootstrap);
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "turn") {
      const parsedBody = voiceTurnBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Voice transcripts are required.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) {
          return unauthorized();
        }
        const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
          voice: true,
          pageKind: parsedBody.data.pageContext?.pageKind ?? null,
        });
        if (quotaResponse) {
          return quotaResponse;
        }
        const proxyResp = await proxyToMicroservice("POST", "/api/v1/voice/respond", parsedBody.data, request, proxyUser);
        if (proxyResp) {
          const data = await proxyJsonResponse(proxyResp);
          if (proxyResp.ok) {
            await recordOriginAiProxyUsage(proxyUser.id, data, {
              voiceText: parsedBody.data.assistantTranscript,
            });
          }
          return new Response(JSON.stringify(data ?? {}), {
            status: proxyResp.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      // Fallback. Transcript errors return before the runtime is touched.
      const plan = new ScopedWritePlan();
      const result = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          return { status: "unauthorized" as const };
        }

        const reply = await commitOriginAiVoiceTurn(
          store,
          user,
          request,
          {
            userTranscript: parsedBody.data.userTranscript,
            assistantTranscript: parsedBody.data.assistantTranscript,
            liveSessionId: parsedBody.data.liveSessionId ?? null,
            responseId: parsedBody.data.responseId ?? null,
            model: parsedBody.data.model ?? null,
            transport: parsedBody.data.transport ?? "gemini_live",
            interrupted: parsedBody.data.interrupted ?? false,
            completionReason: parsedBody.data.completionReason ?? "unknown",
            assistantAudioChunkCount: parsedBody.data.assistantAudioChunkCount ?? 0,
            assistantTranscriptChunkCount: parsedBody.data.assistantTranscriptChunkCount ?? 0,
            assistantTextPartChunkCount: parsedBody.data.assistantTextPartChunkCount ?? 0,
            hadOutputTranscript: parsedBody.data.hadOutputTranscript ?? false,
          },
          toPageContext(parsedBody.data.pageContext),
        );

        if ("error" in reply) {
          return { status: "error" as const, error: reply.error };
        }

        planOriginAiRuntimeWrite(plan, user.id, { awardsPoints: true });
        return { status: "created" as const, reply };
      }, plan.toPersist);

      if (result.status === "unauthorized") {
        return unauthorized();
      }

      if (result.status === "error") {
        return badRequest(result.error, { error: result.error });
      }

      return created(result.reply);
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "stream") {
      const parsedBody = voiceRespondBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Voice audio payload is required.");
      }

      if (!ORIGIN_AI_SERVICE_URL) {
        return badRequest("Streaming requires the Ori microservice.");
      }

      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) {
        return unauthorized();
      }
      const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
        voice: true,
        pageKind: parsedBody.data.pageContext?.pageKind ?? null,
      });
      if (quotaResponse) {
        return quotaResponse;
      }

      const proxyResp = await proxyToMicroserviceStream(
        "POST",
        "/api/v1/voice/stream",
        parsedBody.data,
        request,
        proxyUser,
      );
      if (proxyResp) {
        return proxyResp;
      }
      return badRequest("Ori voice streaming is temporarily unavailable.");
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "respond") {
      const parsedBody = voiceRespondBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Voice audio payload is required.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) {
          return unauthorized();
        }
        const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
          voice: true,
          pageKind: parsedBody.data.pageContext?.pageKind ?? null,
        });
        if (quotaResponse) {
          return quotaResponse;
        }
        const proxyResp = await proxyToMicroservice("POST", "/api/v1/voice/respond", parsedBody.data, request, proxyUser);
        if (proxyResp) {
          const data = await proxyJsonResponse(proxyResp);
          if (proxyResp.ok) {
            await recordOriginAiProxyUsage(proxyUser.id, data, {
              voiceText: extractVoiceText(data),
            });
          }
          return new Response(JSON.stringify(data ?? {}), {
            status: proxyResp.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      // Fallback. Transcription / limit errors return before the runtime is
      // touched; a delivered reply persists the runtime + check-in points.
      const plan = new ScopedWritePlan();
      const result = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          return { status: "unauthorized" as const };
        }

        const reply = await respondOriginAiVoiceTurn(
          store,
          user,
          request,
          {
            audioData: parsedBody.data.audioData,
            mimeType: parsedBody.data.mimeType,
            voiceName: parsedBody.data.voiceName ?? null,
          },
          toPageContext(parsedBody.data.pageContext),
        );

        if ("error" in reply) {
          if (reply.error === "DAILY_TOKEN_LIMIT_EXCEEDED") {
            return { status: "forbidden" as const, error: "You've reached your daily AI usage limit (200k tokens). Please try again tomorrow." };
          }
          if (reply.error === "DAILY_VOICE_LIMIT_EXCEEDED") {
            return { status: "forbidden" as const, error: "You've reached your daily voice limit (10 minutes). Please try again tomorrow." };
          }
          return { status: "error" as const, error: reply.error };
        }

        planOriginAiRuntimeWrite(plan, user.id, { awardsPoints: true });
        return { status: "created" as const, reply };
      }, plan.toPersist);

      if (result.status === "unauthorized") {
        return unauthorized();
      }

      if (result.status === "forbidden") {
        return forbidden(result.error);
      }

      if (result.status === "error") {
        return badRequest(result.error, { error: result.error });
      }

      return created(result.reply);
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "speak") {
      const parsedBody = voiceSpeakBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Voice text payload is required.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) {
          return unauthorized();
        }
        const quotaResponse = checkOriginAiUsageLimit(proxyUser, { voice: true });
        if (quotaResponse) {
          return quotaResponse;
        }
        const proxyResp = await proxyToMicroservice("POST", "/api/v1/voice/speak", parsedBody.data, request, proxyUser);
        if (proxyResp) {
          const data = await proxyJsonResponse(proxyResp);
          if (proxyResp.ok) {
            await recordOriginAiProxyUsage(proxyUser.id, data, {
              voiceText: parsedBody.data.text,
            });
          }
          return new Response(JSON.stringify(data ?? {}), {
            status: proxyResp.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      // Fallback. No store mutation (usage goes through dbUpdateUsageMetrics).
      const result = await withStoreAsyncScoped(async (store) => {
        const user = await requireUserFromRequest(store, request);
        if (!user) {
          return { status: "unauthorized" as const };
        }

        const reply = await speakOriginAiVoiceText({
          text: parsedBody.data.text,
          voiceName: parsedBody.data.voiceName ?? null,
        });

        // Track voice usage
        if (reply.totalDurationSeconds && reply.totalDurationSeconds > 0) {
          const minutes = reply.totalDurationSeconds / 60;
          await dbUpdateUsageMetrics(user.id, { voiceMinutes: minutes });
        }

        return { status: "ok" as const, reply };
      }, null);

      if (result.status === "unauthorized") {
        return unauthorized();
      }

      return ok(result.reply);
    }

    if (slug.length === 2 && slug[0] === "doubt-solver" && slug[1] === "speak-summary") {
      const parsedBody = doubtSolverSpeakSummaryBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Text and languageCode are required.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) {
          return unauthorized();
        }

        // Opt-in Doubt Solver summary speech shares the AI Explainer token budget,
        // not Ori's 10-minute live-voice quota.
        const quotaResponse = checkOriginAiUsageLimit(proxyUser, {
          pageKind: "doubt_solver",
        });
        if (quotaResponse) {
          return quotaResponse;
        }

        const proxyResp = await proxyToMicroservice(
          "POST",
          "/api/v1/chat/doubt-solver/speak-summary",
          parsedBody.data,
          request,
          proxyUser,
        );

        if (proxyResp) {
          const data = await proxyJsonResponse(proxyResp);
          const record = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
          const hasAudio = typeof record?.data === "string" && record.data.length > 0;
          const summaryText =
            typeof record?.summary === "string" && record.summary.trim()
              ? record.summary
              : null;

          // Only charge usage when audio was actually produced, and bill the
          // short spoken summary — not the full explanation text.
          if (proxyResp.ok && hasAudio) {
            await recordOriginAiProxyUsage(proxyUser.id, data, {
              voiceText: summaryText,
            });
          }
          return new Response(JSON.stringify(data ?? {}), {
            status: proxyResp.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      return badRequest("Speak summary requires the Ori microservice.");
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "romanize") {
      const parsedBody = voiceRomanizeBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Transcript text is required.");
      }

      if (ORIGIN_AI_SERVICE_URL) {
        const proxyUser = await resolveProxyUser(request);
        if (!proxyUser) {
          return unauthorized();
        }
        const proxyResp = await proxyToMicroservice(
          "POST",
          "/api/v1/voice/romanize",
          parsedBody.data,
          request,
          proxyUser,
        );
        if (proxyResp) {
          const data = await proxyJsonResponse(proxyResp);
          return new Response(JSON.stringify(data ?? { text: parsedBody.data.text, romanized: false }), {
            status: proxyResp.status,
            headers: { "Content-Type": "application/json" },
          });
        }
      }

      // Local fallback: pass through when microservice is unavailable.
      return ok({ text: parsedBody.data.text, romanized: false });
    }

    if (slug.length === 2 && slug[0] === "voice" && slug[1] === "usage") {
      const parsedBody = voiceUsageBodySchema.safeParse(body);
      if (!parsedBody.success) {
        return badRequest("Valid voiceMinutes is required.");
      }

      const proxyUser = await resolveProxyUser(request);
      if (!proxyUser) {
        return unauthorized();
      }

      const usage = await dbUpdateUsageMetrics(proxyUser.id, {
        voiceMinutes: parsedBody.data.voiceMinutes,
        tokens: parsedBody.data.tokens ?? 0,
      });

      return ok({
        voiceMinutesUsedToday: usage.voiceMinutesUsedToday,
        tokensUsedToday: usage.tokensUsedToday,
      });
    }

    return notFound();
  } catch (error) {
    if (isAuthServiceUnavailableError(error)) throw error;
    return badRequest("Invalid JSON payload.");
  }
}

// PATCH /origin-ai/threads/:threadId — rename / change subject.
async function handlePATCH(request: NextRequest, context: RouteContext) {
  const slug = await resolveSlug(context);
  if (slug.length !== 2 || slug[0] !== "threads") {
    return notFound();
  }
  prefetchProxyUser(request);
  const gateRefusal = await gatesThenRateLimit(
    [requireAiFeature(request, featureForAiRequest(request, slug))],
    () => checkRateLimit(generalLimiter, userIdentifier(request)),
  );
  if (gateRefusal) return gateRefusal;

  let body: unknown;
  try {
    body = await parseJsonBody(request);
  } catch {
    return badRequest("Invalid JSON payload.");
  }
  const parsed = updateThreadBodySchema.safeParse(body ?? {});
  if (!parsed.success) {
    return badRequest("Invalid thread payload.");
  }

  if (ORIGIN_AI_SERVICE_URL) {
    const proxyUser = await resolveProxyUser(request);
    if (!proxyUser) return unauthorized();
    const proxyResp = await proxyToMicroservice(
      "PATCH",
      `/api/v1/chat/threads/${encodeURIComponent(slug[1])}`,
      parsed.data,
      request,
      proxyUser,
    );
    if (proxyResp) {
      const data = await proxyResp.json().catch(() => null);
      return ok({ thread: data ?? null });
    }
  }

  const plan = new ScopedWritePlan();
  const result = await withStoreAsyncScoped(async (store) => {
    const user = await requireUserFromRequest(store, request);
    if (!user) return { status: "unauthorized" as const };
    const session = updateThread(store, user.id, slug[1], {
      title: parsed.data.title,
      subject: parsed.data.subject ?? undefined,
    });
    if (!session) return { status: "not_found" as const };
    plan.forUser(user.id).touch("originAiSessions");
    return { status: "ok" as const, thread: serializeThread(session) };
  }, plan.toPersist);

  if (result.status === "unauthorized") return unauthorized();
  if (result.status === "not_found") return notFound("Thread not found.");
  return ok({ thread: result.thread });
}

// DELETE /origin-ai/threads/:threadId
async function handleDELETE(request: NextRequest, context: RouteContext) {
  const slug = await resolveSlug(context);
  if (slug.length !== 2 || slug[0] !== "threads") {
    return notFound();
  }
  prefetchProxyUser(request);
  const gateRefusal = await gatesThenRateLimit(
    [requireAiFeature(request, featureForAiRequest(request, slug))],
    () => checkRateLimit(generalLimiter, userIdentifier(request)),
  );
  if (gateRefusal) return gateRefusal;

  if (ORIGIN_AI_SERVICE_URL) {
    const proxyUser = await resolveProxyUser(request);
    if (!proxyUser) return unauthorized();
    const proxyResp = await proxyToMicroservice(
      "DELETE",
      `/api/v1/chat/threads/${encodeURIComponent(slug[1])}`,
      null,
      request,
      proxyUser,
    );
    // proxyToMicroservice returns null on transport failure; otherwise we
    // honor the upstream status (204 ok, 404 not found, etc.).
    if (proxyResp) return proxyResp;
  }

  const plan = new ScopedWritePlan();
  const result = await withStoreAsyncScoped(async (store) => {
    const user = await requireUserFromRequest(store, request);
    if (!user) return { status: "unauthorized" as const };
    // deleteThread drops every session row of this user carrying the thread id;
    // remove exactly those rows (by session id) with targeted user-scoped deletes.
    const removedIds = store.originAiSessions
      .filter((entry) => entry.userId === user.id && entry.threadId === slug[1])
      .map((entry) => entry.id);
    const removed = deleteThread(store, user.id, slug[1]);
    if (removed) {
      plan.forUser(user.id);
      for (const id of removedIds) plan.remove("originAiSessions", id);
    }
    return { status: removed ? ("ok" as const) : ("not_found" as const) };
  }, plan.toPersist);

  if (result.status === "unauthorized") return unauthorized();
  if (result.status === "not_found") return notFound("Thread not found.");
  return noContent();
}

export const GET = withAuthOutageGuard(handleGET);
export const POST = withAuthOutageGuard(handlePOST);
export const PATCH = withAuthOutageGuard(handlePATCH);
export const DELETE = withAuthOutageGuard(handleDELETE);
