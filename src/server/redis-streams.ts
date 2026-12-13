/**
 * Generic Redis Streams + code-token KV helpers, extracted from rooms-redis.ts
 * so multiple realtime surfaces (study rooms, CBT rooms) can share one battle-
 * tested implementation. A "namespace" binds a set of key-prefix functions to
 * the shared Redis client (or the in-memory dev fallback). Behavior is
 * byte-identical to the original rooms-redis implementation.
 */

import { Redis } from "@upstash/redis";

type StreamEnvelope<E> = {
  id: string;
  event: E;
};

const redisUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

const sharedRedis: Redis | null =
  redisUrl && redisToken
    ? new Redis({
        url: redisUrl,
        token: redisToken,
      })
    : null;

// Shared in-memory fallback stores (keys are namespaced by prefix, so multiple
// namespaces coexist safely in one process).
const localCodes = new Map<string, { value: string; expiresAt: number }>();
const localStreams = new Map<string, StreamEnvelope<unknown>[]>();
let localStreamSequence = 0;

/**
 * Stream keys are MAXLEN-trimmed but were never expired, so every room that was
 * abandoned (never finished/closed, so never `deleteStream`ed) kept up to ~500
 * entries in Upstash forever. Every append refreshes this TTL, so a live room
 * never loses its stream; one idle for a week is reclaimed.
 */
export const STREAM_TTL_SECONDS = 7 * 24 * 3600;

/**
 * Minimum delay (ms) between empty XREAD polls when Upstash HTTP REST returns
 * immediately instead of honoring `BLOCK`. Prevents 0ms tight loops on SSE routes.
 * 2 s → 4 s on 03/12/2026 (security audit): halves the Redis reads of every
 * idle stream; room events now arrive up to 4 s late, which no screen needs
 * faster.
 */
export const MIN_EMPTY_POLL_MS = 4_000;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function canUseLocalFallback(): boolean {
  return process.env.NODE_ENV !== "production";
}

function setLocal(key: string, value: string, ttlSeconds: number, nx = false): boolean {
  const now = Date.now();
  const current = localCodes.get(key);
  if (current && current.expiresAt <= now) {
    localCodes.delete(key);
  }
  if (nx && localCodes.has(key)) {
    return false;
  }
  localCodes.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
  return true;
}

function getLocal(key: string): string | null {
  const current = localCodes.get(key);
  if (!current) {
    return null;
  }
  if (current.expiresAt <= Date.now()) {
    localCodes.delete(key);
    return null;
  }
  return current.value;
}

/** Margin subtracted from "now" when an SSE connection picks its start id. */
export const STREAM_START_SKEW_MS = 2_000;

/**
 * Where an SSE connection should start reading. Never "$": with XREAD BLOCK,
 * "$" only returns entries added while that one read is blocked, so an event
 * published between two reads (e.g. after a keepalive timeout, or between the
 * client's snapshot fetch and the first read) is silently lost. A concrete id
 * a little in the past is stable across reads; the replayed overlap is
 * harmless because every consumer applies events idempotently.
 */
export function streamStartCursor(lastEventId: string | null | undefined, now = Date.now()): string {
  const resumeFrom = lastEventId?.trim();
  if (resumeFrom) return resumeFrom;
  return `${now - STREAM_START_SKEW_MS}-0`;
}

function parseStreamId(id: string): [number, number] {
  const [milliseconds, sequence] = id.split("-").map((part) => Number(part));
  return [milliseconds || 0, sequence || 0];
}

/** Orders stream ids as (ms, seq) pairs, the way Redis does. */
function compareStreamIds(a: string, b: string): number {
  const [aMs, aSeq] = parseStreamId(a);
  const [bMs, bSeq] = parseStreamId(b);
  return aMs - bMs || aSeq - bSeq;
}

function parseRedisFields(fields: unknown): Record<string, string> {
  if (fields && typeof fields === "object" && !Array.isArray(fields)) {
    return fields as Record<string, string>;
  }
  if (!Array.isArray(fields)) {
    return {};
  }
  const output: Record<string, string> = {};
  for (let index = 0; index < fields.length; index += 2) {
    output[String(fields[index])] = String(fields[index + 1] ?? "");
  }
  return output;
}

function parseRedisStreamResponse<E>(response: unknown): StreamEnvelope<E>[] {
  if (!Array.isArray(response) || response.length === 0) {
    return [];
  }
  const firstStream = response[0];
  if (!Array.isArray(firstStream)) {
    return [];
  }
  const entries = firstStream[1];
  if (!Array.isArray(entries)) {
    return [];
  }
  const parsed: StreamEnvelope<E>[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const [id, fields] = entry;
    const fieldMap = parseRedisFields(fields);
    if (!fieldMap.payload) continue;
    try {
      parsed.push({ id: String(id), event: JSON.parse(fieldMap.payload) as E });
    } catch {
      // Ignore malformed stream entries rather than killing the SSE connection.
    }
  }
  return parsed;
}

export type RedisStreamNamespace<E> = {
  setCodeToken(code: string, jwt: string, id: string, ttlSeconds: number): Promise<boolean>;
  getCodeToken(code: string): Promise<string | null>;
  deleteCode(code: string, id?: string): Promise<void>;
  deleteActiveCode(id: string): Promise<void>;
  getActiveCode(id: string): Promise<{ code: string; ttlSeconds: number } | null>;
  deleteStream(id: string): Promise<void>;
  appendStreamEvent(id: string, event: E): Promise<string | null>;
  readStreamEvents(
    id: string,
    cursor: string,
    options?: { count?: number; blockMs?: number; signal?: AbortSignal },
  ): Promise<StreamEnvelope<E>[]>;
};

export function createRedisStreamNamespace<E>(config: {
  /** Warning label, e.g. "study-rooms" / "cbt". */
  label: string;
  codeKey: (code: string) => string;
  activeCodeKey: (id: string) => string;
  streamKey: (id: string) => string;
  /** Test seam: a Redis client (or null for the local fallback). Defaults to the shared Upstash client. */
  client?: Redis | null;
}): RedisStreamNamespace<E> {
  const { label, codeKey, activeCodeKey, streamKey } = config;
  const redis = config.client === undefined ? sharedRedis : config.client;
  let warnedLocalFallback = false;

  function maybeWarnLocalFallback() {
    if (redis || warnedLocalFallback || process.env.NODE_ENV === "production") {
      return;
    }
    warnedLocalFallback = true;
    console.warn(
      `[${label}] UPSTASH_REDIS_REST_URL/TOKEN are not set. Using in-memory codes and streams in local development.`,
    );
  }

  function requireRedis(): Redis {
    if (!redis) {
      throw new Error(
        `UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required for ${label} in production.`,
      );
    }
    return redis;
  }

  async function readLocalStream(
    id: string,
    cursor: string,
    count: number,
    blockMs: number,
    signal?: AbortSignal,
  ): Promise<StreamEnvelope<E>[]> {
    maybeWarnLocalFallback();
    const key = streamKey(id);
    const deadline = Date.now() + blockMs;
    // Like Redis, "$" means "after the newest entry at the moment this read
    // starts", so it only sees entries appended while this call is waiting.
    const after = cursor === "$" ? (localStreams.get(key)?.at(-1)?.id ?? "0-0") : cursor;

    while (!signal?.aborted) {
      const stream = localStreams.get(key) ?? [];
      const events = stream
        .filter((entry) => compareStreamIds(entry.id, after) > 0)
        .slice(0, count) as StreamEnvelope<E>[];
      if (events.length > 0 || Date.now() >= deadline) {
        return events;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return [];
  }

  return {
    async setCodeToken(code, jwt, id, ttlSeconds) {
      if (!redis) {
        if (!canUseLocalFallback()) requireRedis();
        maybeWarnLocalFallback();
        const didSet = setLocal(codeKey(code), jwt, ttlSeconds, true);
        if (didSet) {
          setLocal(activeCodeKey(id), code, ttlSeconds);
        }
        return didSet;
      }
      const result = await redis.set(codeKey(code), jwt, { ex: ttlSeconds, nx: true });
      if (result === "OK") {
        await redis.set(activeCodeKey(id), code, { ex: ttlSeconds });
        return true;
      }
      return false;
    },

    async getCodeToken(code) {
      if (!redis) {
        if (!canUseLocalFallback()) requireRedis();
        maybeWarnLocalFallback();
        return getLocal(codeKey(code));
      }
      return await redis.get<string>(codeKey(code));
    },

    async deleteCode(code, id) {
      if (!redis) {
        localCodes.delete(codeKey(code));
        if (id) localCodes.delete(activeCodeKey(id));
        return;
      }
      await redis.del(codeKey(code));
      if (id) await redis.del(activeCodeKey(id));
    },

    async deleteActiveCode(id) {
      if (!redis) {
        localCodes.delete(activeCodeKey(id));
        return;
      }
      await redis.del(activeCodeKey(id));
    },

    async getActiveCode(id) {
      if (!redis) {
        if (!canUseLocalFallback()) requireRedis();
        maybeWarnLocalFallback();
        const key = activeCodeKey(id);
        const code = getLocal(key);
        const entry = localCodes.get(key);
        if (!code || !entry) return null;
        return { code, ttlSeconds: Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000)) };
      }
      const key = activeCodeKey(id);
      const [code, ttl] = await Promise.all([redis.get<string>(key), redis.ttl(key)]);
      if (!code || ttl <= 0) {
        return null;
      }
      return { code, ttlSeconds: ttl };
    },

    async deleteStream(id) {
      if (!redis) {
        localStreams.delete(streamKey(id));
        return;
      }
      await redis.del(streamKey(id));
    },

    async appendStreamEvent(id, event) {
      if (!redis) {
        if (!canUseLocalFallback()) requireRedis();
        maybeWarnLocalFallback();
        const key = streamKey(id);
        const stream = localStreams.get(key) ?? [];
        const entryId = `${Date.now()}-${(localStreamSequence += 1)}`;
        stream.push({ id: entryId, event });
        localStreams.set(key, stream.slice(-500));
        return entryId;
      }
      const payload = JSON.stringify(event);
      const key = streamKey(id);
      const entryId = await redis.xadd(
        key,
        "*",
        { type: (event as { type?: string })?.type ?? "event", payload },
        { trim: { type: "MAXLEN", comparison: "~", threshold: 500 } },
      );
      try {
        await redis.expire(key, STREAM_TTL_SECONDS);
      } catch (error) {
        // The event is already published; a missed TTL refresh is retried by
        // the next append, so don't fail the caller over it.
        console.warn(`[${label}] failed to refresh stream TTL for ${key}:`, error);
      }
      return entryId;
    },

    async readStreamEvents(id, cursor, options = {}) {
      const count = options.count ?? 50;
      const blockMs = options.blockMs ?? 20_000;
      if (!redis) {
        if (!canUseLocalFallback()) requireRedis();
        return readLocalStream(id, cursor, count, blockMs, options.signal);
      }
      const startedAt = Date.now();
      const response = await redis.xread(streamKey(id), cursor, { count, blockMS: blockMs });
      const events = parseRedisStreamResponse<E>(response);
      if (events.length === 0 && !options.signal?.aborted) {
        const elapsed = Date.now() - startedAt;
        const minWaitMs = Math.min(blockMs, MIN_EMPTY_POLL_MS);
        if (elapsed < minWaitMs) {
          await sleepWithAbort(minWaitMs - elapsed, options.signal);
        }
      }
      return events;
    },
  };
}


// ── Open-stream cap (security audit 03/12/2026) ─────────────────────────────

/**
 * Every open SSE stream polls Redis about 15 times a minute, and nothing
 * stopped one user opening 50 tabs (or a script opening 500 connections) on the
 * same room. Each stream now takes a slot in a sorted set keyed per user per
 * room. Slots are scored by start time and dropped after `maxAgeMs`, so a
 * function killed at maxDuration (whose `finally` never ran) frees its slot by
 * itself.
 */
export const STREAM_SLOT_MAX_AGE_MS = 90_000;
const localSlots = new Map<string, Map<string, number>>();

export const STREAM_SLOT_ACQUIRE_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`;

export async function acquireStreamSlot(
  key: string,
  max: number,
  now = Date.now(),
): Promise<string | null> {
  const slotId = `${now}-${Math.random().toString(36).slice(2, 10)}`;
  const floor = now - STREAM_SLOT_MAX_AGE_MS;
  if (!sharedRedis) {
    const slots = localSlots.get(key) ?? new Map<string, number>();
    for (const [id, startedAt] of slots) if (startedAt <= floor) slots.delete(id);
    if (slots.size >= max) return null;
    slots.set(slotId, now);
    localSlots.set(key, slots);
    return slotId;
  }
  const redisKey = `stream-slots:${key}`;
  try {
    // One Lua script, so prune + count + add is atomic. Security review
    // 08/12/2026: the old count-then-add in two round trips let a burst of
    // parallel opens all read the same count and all get a slot.
    const admitted = await sharedRedis.eval(
      STREAM_SLOT_ACQUIRE_LUA,
      [redisKey],
      [String(floor), String(max), String(now), slotId, String(STREAM_SLOT_MAX_AGE_MS)],
    );
    return Number(admitted) === 1 ? slotId : null;
  } catch {
    // Redis trouble must never block a live exam: let the stream open.
    return slotId;
  }
}

export async function releaseStreamSlot(key: string, slotId: string | null): Promise<void> {
  if (!slotId) return;
  if (!sharedRedis) {
    localSlots.get(key)?.delete(slotId);
    return;
  }
  try {
    await sharedRedis.zrem(`stream-slots:${key}`, slotId);
  } catch {
    // ages out on its own
  }
}

/** Plain 429 for a refused stream; EventSource clients retry later on their own. */
export function tooManyStreamsResponse(): Response {
  return new Response(JSON.stringify({ detail: "Too many open live connections. Close other tabs and try again." }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "30", "Cache-Control": "no-store" },
  });
}
