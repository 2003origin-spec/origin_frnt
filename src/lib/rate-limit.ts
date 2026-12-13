import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

import { metric } from "@/lib/metrics";
import { isHostedProductionEnv } from "@/lib/required-env";
import { getRateLimitMode, isLockdown, rateLimitDivisor, type RateLimitMode } from "@/server/incidents";

type AppRateLimitResult = {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
};

export type AppRateLimiter = {
  limit(identifier: string): Promise<AppRateLimitResult>;
  /** Budget left for `identifier` WITHOUT consuming a hit (lockout checks). */
  remaining(identifier: string): Promise<number>;
  /** Forget every hit recorded for `identifier` (e.g. clear a lockout after a password reset). */
  reset(identifier: string): Promise<void>;
  /**
   * When true, a limiter-backend failure DENIES the request instead of
   * allowing it. Reserved for credential-guessing surfaces (login, OTP,
   * code / coupon failure counters): there an outage must not turn into an
   * unthrottled brute force. Everything else stays fail-open so an Upstash
   * blip never logs real users out or blocks reads.
   */
  failClosed: boolean;
  /**
   * The window's budget (hits allowed), when the limiter knows it. With
   * `remaining()` it tells "no hit yet in this window" (remaining === max)
   * apart from "some hits" — the join-code IP gate's "has this user missed?".
   */
  max?: number;
};

type SlidingWindowDuration = Parameters<typeof Ratelimit.slidingWindow>[1];

type LimiterOptions = { failClosed?: boolean };

/** `"60 s"` / `"10 m"` / `"1 h"` / `"1 d"` → milliseconds. */
export function windowToMs(window: SlidingWindowDuration): number {
  const match = /^(\d+)\s*(ms|s|m|h|d)$/.exec(String(window).trim());
  if (!match) throw new Error(`[rate-limit] unsupported window "${window}"`);
  const n = Number(match[1]);
  const unit = match[2];
  return unit === "ms" ? n : unit === "s" ? n * 1000 : unit === "m" ? n * 60_000 : unit === "h" ? n * 3_600_000 : n * 86_400_000;
}

const redisUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
const redis =
  redisUrl && redisToken
    ? new Redis({
        url: redisUrl,
        token: redisToken,
      })
    : null;

function isHostedProduction(): boolean {
  return isHostedProductionEnv(process.env);
}

let hasWarnedMissingRedis = false;

function warnMissingRedisOnce(): void {
  if (!isHostedProduction() || hasWarnedMissingRedis) return;
  hasWarnedMissingRedis = true;
  console.error(
    "[rate-limit] UPSTASH_REDIS_REST_URL/TOKEN are not set. Falling back to a per-instance in-memory limiter.",
  );
  metric("origin.rate_limit.degraded", { reason: "missing_redis" });
}

/**
 * Per-instance sliding-window limiter used when Upstash is not configured.
 * It replaces the old no-op (which allowed everything, so a deploy that lost
 * the two env vars shipped with zero rate limiting). Counters live in this
 * process only — on a serverless fleet that is a weaker guard than Redis,
 * never no guard. Bounded: the map is cleared past 10k identifiers.
 */
export function createMemoryLimiter(
  limit: number,
  windowMs: number,
  options: LimiterOptions = {},
  now: () => number = Date.now,
): AppRateLimiter {
  const hits = new Map<string, number[]>();
  const live = (identifier: string): number[] => {
    const cutoff = now() - windowMs;
    return (hits.get(identifier) ?? []).filter((t) => t > cutoff);
  };
  return {
    failClosed: Boolean(options.failClosed),
    max: limit,
    async limit(identifier) {
      const arr = live(identifier);
      const success = arr.length < limit;
      if (success) arr.push(now());
      if (hits.size >= 10_000 && !hits.has(identifier)) hits.clear();
      hits.set(identifier, arr);
      return { success, limit, remaining: Math.max(0, limit - arr.length), reset: now() + windowMs };
    },
    async remaining(identifier) {
      return Math.max(0, limit - live(identifier).length);
    },
    async reset(identifier) {
      hits.delete(identifier);
    },
  };
}

function createLimiter(
  limit: number,
  prefix: string,
  window: SlidingWindowDuration = "60 s",
  options: LimiterOptions = {},
): AppRateLimiter {
  if (!redis) {
    warnMissingRedisOnce();
    return createMemoryLimiter(limit, windowToMs(window), options);
  }

  const windowMs = windowToMs(window);
  // Owned here (instead of the library's default) so `reset` can drop the
  // in-process "blocked until" entry for exactly one identifier.
  const ephemeralCache = new Map<string, number>();
  const upstash = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(limit, window),
    prefix,
    ephemeralCache,
  });
  // Security audit 03/12/2026: on an Upstash error (or its 5 s timeout, which
  // @upstash/ratelimit reports as success) a fail-open limiter used to let EVERY
  // request through: AI, voice, email sends, checkout. Now it falls back to a
  // per-server memory window with the same budget, so real users still pass and
  // one abuser is still capped. A fail-closed limiter treats a timeout as an
  // error, so credential guessing is never let through by a slow Redis.
  const fallback = createMemoryLimiter(limit, windowMs, options);
  return {
    failClosed: Boolean(options.failClosed),
    max: limit,
    limit: async (identifier) => {
      try {
        const result = await upstash.limit(identifier);
        if (result.reason !== "timeout") return result;
        if (options.failClosed) throw new Error(`[rate-limit] ${prefix} timed out`);
      } catch (error) {
        if (options.failClosed) throw error;
        console.error(`[rate-limit] ${prefix} backend failed; using the per-server fallback window`, error);
      }
      metric("origin.rate_limit.degraded", { reason: "memory_fallback" });
      return fallback.limit(identifier);
    },
    remaining: async (identifier) => (await upstash.getRemaining(identifier)).remaining,
    // NOT upstash.resetUsedTokens: in @upstash/ratelimit 2.0.8 that runs a Lua
    // `SCAN ... MATCH <prefix>:<identifier>:*` over the WHOLE keyspace (blocking
    // Redis), with the identifier (an email) unescaped as a glob. A sliding
    // window only ever lives in `<prefix>:<identifier>:<windowIndex>` for the
    // current and previous window, so delete exactly those (plus the next one,
    // for an instance whose clock is a little ahead) — no pattern at all.
    reset: async (identifier) => {
      const base = `${prefix}:${identifier}`;
      const current = Math.floor(Date.now() / windowMs);
      ephemeralCache.delete(base);
      await redis.del(`${base}:${current - 1}`, `${base}:${current}`, `${base}:${current + 1}`);
    },
  };
}

// REST login (/api/users/login) and account deletion. Credential surface →
// fail closed.
export const authLimiter = createLimiter(5, "rl:auth", "60 s", { failClosed: true });

// Logins (the Server Actions and REST /api/users/login) go through
// `loginGate` (src/server/auth-login-gate.ts). Four layers, all fail-closed:
//  - per-IP THROUGHPUT, counted on every attempt. Loose on purpose: a coaching
//    centre / school NAT or a mobile CGNAT pool is one address, and a class
//    signing in together must not hit it;
//  - per-IP FAILURES, across all accounts (credential stuffing from one IP).
//    A backstop only, so it is loose (200 / 10 min): a school NAT or CGNAT IP
//    is one address, and 30 let one class's typos lock everyone behind it out
//    of every sign-in method. Password and OTP count on separate IP keys, and
//    Google sign-in never counts (a rejected Google token is not a guess);
//  - per account + client IP prefix (/24, /48) FAILURES — the brute-force
//    guard. Keyed with the prefix so a stranger who knows someone's email
//    cannot lock them out from elsewhere;
//  - per account FAILURES from anywhere, a looser backstop against guessing
//    spread over many prefixes.
export const loginIpLimiter = createLimiter(120, "rl:login-ip", "10 m", { failClosed: true });
export const loginIpFailureLimiter = createLimiter(200, "rl:login-ip-fail", "10 m", { failClosed: true });
export const loginFailureLimiter = createLimiter(8, "rl:login-fail", "15 m", { failClosed: true });
export const loginAccountFailureLimiter = createLimiter(50, "rl:login-acct-fail", "1 h", { failClosed: true });

// Outbound-email + OTP abuse guards. Server Actions bypass middleware, so the
// email-send / OTP-verify actions self-limit per IP (and per email at the call
// site) using these. `emailSendLimiter` is deliberately over a long window —
// the threat is outbound-mail volume (SES/SMTP domain-reputation), not latency.
// OTP limits are split per-EMAIL vs per-IP. Many students share one public IP
// (school / coaching-centre / hostel NAT + CGNAT), so a per-IP cap of a handful
// blocks a whole class. The real abuse vector is spamming ONE address / brute-
// forcing ONE code, which the per-email limits guard; the per-IP limiters are a
// loose backstop against a single IP blasting thousands of different addresses.
export const emailSendLimiter = createLimiter(6, "rl:email-send", "10 m"); // per email
export const emailSendIpLimiter = createLimiter(60, "rl:email-send-ip", "10 m"); // per IP (classroom-friendly)
export const otpVerifyEmailLimiter = createLimiter(10, "rl:otp-verify-email", "10 m", { failClosed: true }); // per email (brute-force guard)
export const otpVerifyLimiter = createLimiter(100, "rl:otp-verify", "10 m", { failClosed: true }); // per IP (loose backstop)
// Daily per-email cap on guessing any emailed code (signup/login OTP, password
// reset, CBT teacher login). Security audit 03/12/2026: the 10-minute windows and
// per-code counters reset on resend, so one account could take ~1,400–4,300
// guesses a day (≈4–12 % takeover odds a month). 20 a day keeps a real user who
// mistypes a few times safe and puts guessing below 0.1 % a month.
// OGCode "live practicing" presence actions (heartbeats + list counts), per user.
// A normal user with a list tab and a question tab makes ~5 calls a minute.
// Security audit 03/12/2026: before this a script could drive ~1,000 Redis
// commands a second through these actions.
export const ogcodePresenceLimiter = createLimiter(20, "rl:ogcode-presence", "60 s");
// To-do task create/edit, per user (security audit 03/12/2026; see src/server/task-limits.ts).
export const taskWriteLimiter = createLimiter(30, "rl:task-write", "60 s");
// Counted on WRONG guesses only (src/server/code-guess-gate.ts). Security review
// 08/12/2026: counting every attempt per email let anyone who knew an email lock
// that person (CBT teacher, admin, student) out of code sign-in for a day, and the
// CBT path's distinct "too many" reply revealed which emails are teachers. Now:
// 20 wrong a day per email + network prefix (/24, /48), and a looser 60 a day per
// email from anywhere (≈0.18 % guessing odds a month on a 6-digit code).
export const codeGuessDailyLimiter = createLimiter(20, "rl:code-guess-day", "24 h", { failClosed: true });
export const codeGuessAccountDailyLimiter = createLimiter(60, "rl:code-guess-acct-day", "24 h", { failClosed: true });

// Token-refresh flood guard. Generous on purpose: a single client can burst
// refreshes across tabs, and CGNAT pools share one Vercel-resolved IP, so this
// only trips single-IP floods — it must never look like an expired session to a
// real user. Keyed by IP.
export const refreshLimiter = createLimiter(120, "rl:refresh", "60 s");

export const aiLimiter = createLimiter(10, "rl:ai");

export const voiceLimiter = createLimiter(5, "rl:voice");
// Per-turn voice and other Gemini-backed origin-ai routes (transcribe, speak,
// voice respond/stream/turn, speak-summary). Security audit 03/12/2026: these ran
// on the 240/min general limit; a voice conversation needs ~3 calls per turn.
// GET /api/origin-ai/session: each new browser session id makes origin-ai
// write rows, so it gets its own small budget (security audit 03/12/2026).
export const aiSessionReadLimiter = createLimiter(30, "rl:ai-session-read", "60 s");
export const voiceTurnLimiter = createLimiter(40, "rl:voice-turn");

export const submitLimiter = createLimiter(20, "rl:submit");

/** Rank Predictor burst limiter for signed-in users (plan §8.3: 60/min/user). */
export const rankPredictorLimiter = createLimiter(60, "rl:rank-predictor", "60 s");
// Logged-out visitors (plan §8.3), on top of the 2-a-day rule: 10/min per device (valid rp_did cookie)…
export const rankPredictorAnonLimiter = createLimiter(10, "rl:rank-predictor-anon", "60 s");
// …and 20/min per hashed IP for requests WITHOUT a valid cookie (new devices). A real new device sends
// one cookie-less request, so college Wi-Fi is fine; a cookie-less script is stopped here.
export const rankPredictorNewDeviceLimiter = createLimiter(20, "rl:rank-predictor-new-device", "60 s");
// GET status (checks left today): read-only, per hashed IP.
export const rankPredictorStatusLimiter = createLimiter(30, "rl:rank-predictor-status", "60 s");

/** Shared per-user budget for read-only GET endpoints (assessments, study,
 * notifications, ...). One OGCode list mount fires ~9 GETs (5 facet levels +
 * questions + stats + chapters) and a practice loop (list → question → back)
 * burns ~15, so the old 60/min cap 429'd active students mid-practice.
 * Tunable via ORIGIN_GENERAL_RATE_LIMIT (default 240/min). */
const generalCap = (() => {
  const raw = process.env.ORIGIN_GENERAL_RATE_LIMIT?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 240;
})();
export const generalLimiter = createLimiter(generalCap, "rl:general");

/** Catch-all limiter for teacher/admin/enrollment mutation endpoints
 * applied in middleware (and, for /api/mobile, /api/notes and /api/now, in
 * their route handlers — src/server/shared-mutation-limit.ts). Per-route
 * limiters (auth, ai, voice, submit, room*) take precedence — this is the
 * floor that catches everything else. Tunable via ORIGIN_MUTATION_RATE_LIMIT
 * (default 60/min). */
const mutationCap = (() => {
  const raw = process.env.ORIGIN_MUTATION_RATE_LIMIT?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
})();
export const mutationLimiter = createLimiter(mutationCap, "rl:mut");

export const roomCreateLimiter = createLimiter(10, "rl:room-create", "1 h");

export const roomCodeLimiter = createLimiter(6, "rl:room-code", "1 h");

export const roomJoinLimiter = createLimiter(30, "rl:room-join", "1 h");

export const roomChatLimiter = createLimiter(10, "rl:room-chat", "60 s");

// Study Mode switches (Server Action; keyed per user). Bounds DB churn and
// cache-key thrash from someone hammering the toggle — NOT an abuse guard:
// switching modes grants nothing (the daily challenge carries no bonus points,
// only ordinary OG Code scoring). Generous enough that no real student trips it.
export const studyModeLimiter = createLimiter(20, "rl:study-mode", "1 h");

// CBT surface limiters. OTP is checked in the CBT auth server actions (which
// bypass middleware); the rest are applied in-handler on the public student
// surface. Keyed per-email/per-ip/per-room/per-participant by the caller.
export const cbtOtpLimiter = createLimiter(5, "rl:cbt-otp", "15 m", { failClosed: true });

// CBT student surface (in-handler; keyed per ip+room / ip+code / participant).
// Join throughput, keyed by (ip, room slug). A computer lab shares one NAT IP,
// so this ceiling has to fit a whole room plus the rejoins that follow a crash
// — the previous 10/hour blocked the 11th student of the hour outright. Brute
// force is guarded by cbtJoinFailureLimiter below, which only counts *wrong*
// room codes, so the real secret stays as protected as it was.
export const cbtJoinLimiter = createLimiter(120, "rl:cbt-join", "10 m");
// Counted on a 403 by withRoomCodeGuard; once spent, further WRONG codes get
// 429 but a correct code still gets in (one student must not lock a whole lab
// out). The guessing cap is cbtJoinLimiter's throughput above against a
// 6-character code from a 32-letter alphabet (~10^9), which stays out of reach.
export const cbtJoinFailureLimiter = createLimiter(30, "rl:cbt-join-fail", "1 h", { failClosed: true });
// Identity recovery: reclaiming an idle attempt by name, and the probe that
// offers it. Bounded so names can't be enumerated cheaply.
export const cbtReclaimLimiter = createLimiter(20, "rl:cbt-reclaim", "15 m");
// Keyed by IP + normalised room code. Security review 08/12/2026: the key used the
// raw typed code, so "AB CD" / "AB-CD" / "abcd" each got a fresh budget; and every
// resume counted, so one lab behind one IP was locked out after a power cut.
// Now successful resumes only count toward a loose flood cap, and the tight
// budget is spent by FAILED guesses (unknown student ID) only.
export const cbtResumeLimiter = createLimiter(300, "rl:cbt-resume", "15 m");
export const cbtResumeFailLimiter = createLimiter(30, "rl:cbt-resume-fail", "15 m");
export const cbtAutosaveLimiter = createLimiter(60, "rl:cbt-autosave", "60 s");
export const cbtExportLimiter = createLimiter(6, "rl:cbt-export", "1 h");
// Report cards. The student's CBT ID is the credential, so the FAILURE limiter
// is the one that matters — it is what makes guessing a classmate's 6-character
// code impractical. The throughput limiter is generous because a whole class
// opening the same link shares one NAT IP, and each of them will legitimately
// re-open the page (print, share, come back later).
export const cbtReportUnlockLimiter = createLimiter(60, "rl:cbt-report", "15 m");
export const cbtReportFailureLimiter = createLimiter(10, "rl:cbt-report-fail", "1 h", { failClosed: true });

// ── Payments (V1/RAZORPAY_PAYMENTS_PLAN.md E12, E10) ─────────────────────────
// Applied in-handler on /api/payments/*, keyed per user and per IP.
//
// Checkout creates a real Razorpay order on every call, so the per-USER cap is
// the meaningful one — it bounds how much junk a single account can push into
// the Razorpay dashboard. The per-IP cap is deliberately looser for the same
// reason as the CBT limiters above: coaching centres, hostels and CGNAT put
// whole cohorts behind one address, and a tight IP cap would block the 11th
// student of the hour from paying. Idempotency (not rate limiting) is what
// stops a double-tap becoming a double charge.
export const paymentsCheckoutLimiter = createLimiter(10, "rl:pay-checkout", "60 s");
export const paymentsCheckoutIpLimiter = createLimiter(60, "rl:pay-checkout-ip", "10 m");

// Coupon validation is a code-guessing surface: a student who can probe it
// cheaply can enumerate other people's discount codes. Mirrors the CBT
// join/report split — a generous THROUGHPUT cap so legitimate typing and
// re-checks never trip, plus a tight FAILURE cap that only counts codes that
// did not resolve, which is what actually makes enumeration impractical.
export const paymentsCouponLimiter = createLimiter(30, "rl:pay-coupon", "10 m");
export const paymentsCouponFailureLimiter = createLimiter(12, "rl:pay-coupon-fail", "1 h", { failClosed: true });

// Student join codes (Phase 3 join, Phase 14 Flow-1 redeem) are the ONLY
// credential for a free Flow-1 subject, and older default codes carry just a
// 4-character random suffix after the institute's public name. These FAILURE
// budgets count only codes that did not resolve (and, on the teacher code-
// availability check, only "available" answers — each one is a wasted guess).
// Shared by every join-code surface so an attacker cannot round-robin
// endpoints. The PER-USER budget is the guessing guard: checked fail-CLOSED
// before the lookup (see checkFailureBudget). The PER-IP budget is only a
// loose backstop, charged on a miss and enforced only against further misses:
// a correct code is never refused because of it. A coaching centre, hostel or
// carrier CGNAT puts a whole cohort behind one IP, and the old 30/h pre-check
// let one student's (or a class's) typos block every join on that IP, on
// every institute, with the right code. Flagged failClosed like every other
// credential-guessing limiter above.
export const joinCodeFailureLimiter = createLimiter(10, "rl:join-code-fail", "1 h", { failClosed: true }); // per user
export const joinCodeFailureIpLimiter = createLimiter(300, "rl:join-code-fail-ip", "1 h", { failClosed: true }); // per IP (classroom NAT)
// The teacher onboarding form checks availability as the teacher types (500 ms
// debounce), so its miss budget is looser; it is teacher/admin-only anyway.
export const codeCheckFailureLimiter = createLimiter(60, "rl:code-check-fail", "1 h", { failClosed: true }); // per user
export const codeCheckFailureIpLimiter = createLimiter(200, "rl:code-check-fail-ip", "1 h", { failClosed: true }); // per IP

// Client-side payment verification (the post-checkout fast path). Generous —
// it is signature-verified and idempotent, and a student legitimately retries
// it if the first call races the page unload.
export const paymentsVerifyLimiter = createLimiter(30, "rl:pay-verify", "60 s");

// Origin Notes (V1/NOTES_PLAN.md §10). Mistake reports are per student per
// hour; upload tickets per uploader per hour (admins now, students in Phase 3).
export const notesReportLimiter = createLimiter(20, "rl:notes-report", "1 h");
export const notesUploadLimiter = createLimiter(120, "rl:notes-upload", "1 h");
export const notesShareLimiter = createLimiter(60, "rl:notes-share", "1 h");
// Student messaging: an abuse ceiling on sends (start + reply) on top of the
// daily unit cap, and reports per student per hour.
export const messagingSendLimiter = createLimiter(30, "rl:msg-send", "60 s");
export const messagingReportLimiter = createLimiter(20, "rl:msg-report", "1 h");
// Study Music: signed play links per user per hour (V1/STUDY_MUSIC_PLAN.md §4.6).
export const musicUrlLimiter = createLimiter(300, "rl:music-url", "1 h");

/**
 * Per-key check for Server Actions, which need a boolean rather than the
 * Response that `checkRateLimit` returns. Never throws. On a limiter-backend
 * error the request is ALLOWED unless the limiter (or `opts`) is fail-closed:
 * a brief Upstash blip must not block token refresh and log users out, but it
 * must not open a credential-guessing surface either. Returns true when the
 * request may proceed. Does not consult incident mode.
 */
export async function isWithinLimit(
  limiter: AppRateLimiter,
  identifier: string,
  opts?: { failClosed?: boolean },
): Promise<boolean> {
  try {
    const { success } = await limiter.limit(identifier);
    return success;
  } catch (error) {
    const failClosed = opts?.failClosed ?? limiter.failClosed;
    console.error(
      `[rate-limit] limiter backend failed; ${failClosed ? "DENYING" : "allowing"} request in degraded mode`,
      error,
    );
    metric("origin.rate_limit.degraded", { reason: "backend_error" });
    return !failClosed;
  }
}

/**
 * True when `identifier` has exhausted its budget on `limiter`, WITHOUT
 * consuming a hit. Used for failure-counting limiters (login lockout), where
 * the gate must not itself eat the budget. Read-only, so a backend error
 * reports "not locked"; the companion `isWithinLimit` gate is what fails closed.
 */
export async function isLockedOut(limiter: AppRateLimiter, identifier: string): Promise<boolean> {
  try {
    return (await limiter.remaining(identifier)) <= 0;
  } catch (error) {
    console.error("[rate-limit] lockout read failed; treating as not locked", error);
    return false;
  }
}

/** Clears `identifier`'s counter on `limiter`. Never throws (a failed clear only leaves the window to expire). */
export async function resetLimit(limiter: AppRateLimiter, identifier: string): Promise<void> {
  try {
    await limiter.reset(identifier);
  } catch (error) {
    console.error("[rate-limit] counter reset failed", error);
  }
}

export async function checkRateLimit(
  limiter: AppRateLimiter,
  identifier: string,
  options?: {
    honorIncidentMode?: boolean;
    /** Incident mode the caller already read (the Edge middleware passes its
     * non-blocking snapshot), so this does not block on a fresh Redis read. */
    incidentMode?: RateLimitMode;
  },
): Promise<Response | null> {
  let mode: RateLimitMode = "normal";
  if (options?.honorIncidentMode !== false) {
    try {
      mode = options?.incidentMode ?? (await getRateLimitMode());
    } catch (error) {
      console.error("[rate-limit] failed to read incident mode; defaulting to 'normal'", error);
    }
    if (isLockdown(mode)) {
      return new Response(
        JSON.stringify({
          error: "Mutations are temporarily disabled by an active incident.",
          mode,
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "60",
            "X-RateLimit-Mode": mode,
          },
        },
      );
    }
  }

  let result: AppRateLimitResult;
  try {
    result = await limiter.limit(identifier);
  } catch (error) {
    console.error(
      `[rate-limit] limiter backend failed; ${limiter.failClosed ? "DENYING" : "allowing"} request in degraded mode`,
      error,
    );
    metric("origin.rate_limit.degraded", { reason: "backend_error" });
    if (!limiter.failClosed) return null;
    return new Response(
      JSON.stringify({ error: "This check is temporarily unavailable. Please try again shortly." }),
      {
        status: 503,
        headers: { "Content-Type": "application/json", "Retry-After": "30" },
      },
    );
  }

  const { success, limit, remaining, reset } = result;
  // Apply incident-mode divisor on top of the raw success — relaxed
  // doubles the budget, strict halves it. Implementation: convert to a
  // virtual "effective remaining" against an effective cap.
  const divisor = rateLimitDivisor(mode);
  const effectiveLimit = divisor === 1 ? limit : Math.max(1, Math.floor(limit / divisor));
  const used = limit - remaining;
  const effectiveRemaining = Math.max(0, effectiveLimit - used);
  const effectiveSuccess = success && effectiveRemaining > 0;

  if (!effectiveSuccess) {
    return new Response(
      JSON.stringify({ error: "Too many requests. Please slow down." }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "X-RateLimit-Limit": String(effectiveLimit),
          "X-RateLimit-Remaining": String(effectiveRemaining),
          "X-RateLimit-Reset": String(reset),
          "X-RateLimit-Mode": mode,
          "Retry-After": String(Math.ceil((reset - Date.now()) / 1000)),
        },
      }
    );
  }
  return null;
}

/** One budget to check / charge: a failure limiter plus the key it is charged under. */
export type FailureBudgetKey = { limiter: AppRateLimiter; identifier: string };

function tooManyFailures(reset: number): Response {
  return new Response(
    JSON.stringify({ error: "Too many incorrect attempts. Please try again later." }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))),
      },
    },
  );
}

/**
 * FAIL-CLOSED pre-check for failure budgets, run BEFORE the guess is evaluated
 * (so an exhausted key cannot keep guessing and simply stop being charged once
 * it hits). Reads the budget without consuming it (`AppRateLimiter.remaining`).
 * Returns a 429 when any key is exhausted — and ALSO when the limiter backend
 * errors: unlike `isLockedOut` (a read that fails open, paired with a
 * fail-closed gate), a guessing surface must not open up during a Redis blip.
 * With no Redis configured the per-instance memory limiter counts misses too.
 */
export async function checkFailureBudget(keys: FailureBudgetKey[]): Promise<Response | null> {
  for (const { limiter, identifier } of keys) {
    try {
      // `remaining()` carries no reset time; a minute is a safe Retry-After
      // (an exhausted key just gets the same 429 again until its window slides).
      if ((await limiter.remaining(identifier)) <= 0) return tooManyFailures(Date.now() + 60_000);
    } catch (error) {
      console.error("[rate-limit] failure-budget backend failed; blocking (fail-closed)", error);
      metric("origin.rate_limit.degraded", { reason: "failure_budget_backend_error" });
      return tooManyFailures(Date.now() + 60_000);
    }
  }
  return null;
}

/**
 * Charges one failure (a miss) to every key. Best-effort: a backend error is
 * logged, never thrown — the caller is already answering "not found".
 * Returns a 429 when this miss went past any key's budget (callers that only
 * want the charge can ignore it), so a charge-only key can refuse further
 * WRONG guesses without ever refusing a correct one.
 */
export async function recordFailure(keys: FailureBudgetKey[]): Promise<Response | null> {
  let overReset: number | null = null;
  for (const { limiter, identifier } of keys) {
    try {
      const { success, reset } = await limiter.limit(identifier);
      if (!success) overReset = Math.max(overReset ?? 0, reset);
    } catch (error) {
      console.error("[rate-limit] failure-budget charge failed", error);
      metric("origin.rate_limit.degraded", { reason: "failure_budget_backend_error" });
    }
  }
  return overReset === null ? null : tooManyFailures(overReset);
}
