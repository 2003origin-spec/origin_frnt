export type UserRole = "student" | "teacher" | "admin" | "cbt_teacher";

export type RoutePolicy =
  | { kind: "public" }
  | { kind: "authenticated" }
  | { kind: "role"; roles: UserRole[] }
  | { kind: "internal"; tokenName: "INTERNAL_CRON_TOKEN" }
  | { kind: "membership" }
  | { kind: "unconfigured" };

export const PUBLIC_API_PATHS = [
  "/api/health",
  "/api/users/login",
  "/api/users/register",
  "/api/users/google-login",
  "/api/users/token/refresh",
  // Phase 13 drain receiver — auth is HMAC body signature (verified in
  // handler), not a bearer token, so this path is excluded from the
  // INTERNAL_CRON_TOKEN policy applied to /api/internal/*.
  "/api/internal/observability/drain",
  // Lesson explainer authoring worker callbacks — the worker holds its own
  // LESSON_WORKER_TOKEN (checked in the handler), never INTERNAL_CRON_TOKEN.
  // Same model as the drain receiver above. allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3.
  "/api/internal/lessons/worker",
  // Premium subscriptions webhook — Razorpay signs the body with an HMAC
  // (verified in handler via x-razorpay-signature); there is no session
  // cookie or bearer token, so it is public at the edge.
  "/api/subscriptions/webhook",
  // Connect (Flow-2 batch tuition) webhook — same Razorpay HMAC model as the
  // subscriptions webhook; public at the edge, verified in the handler.
  "/api/connect/webhook",
  // Rail-A one-time payment webhook — public at the edge; the handler verifies
  // the raw-body Razorpay HMAC before recording the durable event ledger.
  "/api/payments/webhook",
  // Student-facing pricing is intentionally public so the premium page can
  // render before a session is established.  Checkout remains authenticated;
  // this snapshot contains no user-specific data and is rate-limited in the
  // handler.
  "/api/pricing",
  // Origin NOW guardian consent — the guardian opening the emailed link has no
  // Origin account; the single-use token is the credential (V1/ORIGIN_NOW_PLAN.md).
  "/api/now/consent/preview",
  "/api/now/consent/confirm",
  // Landing-page public data — no auth required; rate-limited by Upstash in handler.
  "/api/public/live-stats",
  "/api/public/activity-feed",
  "/api/public/demo-solve",
  // Rank Predictor prediction endpoint (V1/PERCENTILE_PREDICTOR_PLAN.md §7.1).
  // Public at the edge; the handler verifies the JWT itself (§8.2). Stage 2:
  // signed-in only (401 otherwise); Stage 3 opens it with the 2/day limit.
  "/api/public/rank-predictor",
  // Android shell governance config — fetched pre-auth at app cold start
  // (ANDROID_HYBRID_APP_PLAN.md §5.2); CDN-cached, no session data.
  "/api/mobile/config",
  // Browser link-out handoff — the one-time token IS the credential (verified +
  // single-use in the handler); it necessarily runs in a browser with no
  // session cookie yet (plan §5.4). GET only 303s to /auth/handoff; the POST
  // from that page consumes the token. The POST is also in the middleware's
  // CSRF_EXEMPT_API_PATHS (this list is path-only and does NOT exempt CSRF) —
  // the handler enforces same-origin via `Origin` + `Sec-Fetch-Site` instead.
  "/api/mobile/link-out/consume",
] as const;

export const INTERNAL_API_PREFIXES = ["/api/internal"] as const;

export const AUTHENTICATED_API_PREFIXES = [
  "/api/assessments",
  "/api/interaction",
  "/api/origin-ai",
  "/api/study",
  "/api/users",
  "/api/study-rooms",
  "/api/teacher",
  "/api/enrollments",
  "/api/study-materials",
  "/api/admin",
  "/api/marketplace",
  "/api/subscriptions",
  // Rail-A checkout, verify, order history and coupon preview are authenticated
  // in their handlers; the webhook is the exact public exception above.
  "/api/payments",
  "/api/connect",
  "/api/social",
  // AI Feature Toggle epic — student poll endpoint /api/ai-access/me (JWT only,
  // no DB). /api/admin/ai-access/* is already covered by the "/api/admin" prefix.
  "/api/ai-access",
  // Android app endpoints (link-out issue, push-token registry). The two
  // public exceptions above are matched before this prefix.
  "/api/mobile",
  // Weekly Contest — student attempt surface (register/paper/answers/submit/
  // state). Authenticated JWT users; gated in-handler by the `contest` flag +
  // registration/eligibility. /api/admin/contest/* is already covered by
  // "/api/admin". Plan: V1/CONTEST_ORBIT_IMPLEMENTATION_PLAN.md.
  "/api/contest",
  // Origin Notes — student library reads, stars, reports (single catch-all,
  // student-only + `notes` flag enforced in the handler). The admin side,
  // /api/admin/notes/*, is covered by "/api/admin". Plan: V1/NOTES_PLAN.md.
  "/api/notes",
  // Origin NOW — live doubt solving + Ori Coins wallet + solver registration.
  // Authenticated JWT users; the `originNow` flag, the pilot cohort and the
  // helper row are all checked in-handler (being a helper is a row, not a
  // login role). /api/admin/now/* is covered by "/api/admin" and QStash/cron
  // callbacks live under /api/internal/now/*. Plan: V1/ORIGIN_NOW_PLAN.md.
  "/api/now",
  // Student messaging for the website — the same handler and shapes as
  // /api/mobile/messages* (src/server/messaging/routes.ts). Cookie session;
  // CSRF + mutation limiter on writes here at the edge; the studentMessaging +
  // studentSocial flags and the student role are checked in the handler.
  // /api/admin/messaging/* is covered by "/api/admin".
  "/api/messages",
  // Study Music — track list, signed play links, prefs, listening heartbeat
  // (single catch-all, same handlers as /api/mobile/music/*). The studyMusic
  // flag and the student / teacher role are checked in the handler; writes
  // charge the shared mutation limiter there (HANDLER_LIMITED_MUTATION_PREFIXES).
  // /api/admin/music/* is covered by "/api/admin". Plan: V1/STUDY_MUSIC_PLAN.md.
  "/api/music",
  // Lesson explainer — catalog, lesson manifests (script + signed narration
  // links), progress, concept-check events, practice picks (single catch-all).
  // The `lessons` flag and the student / teacher role are checked in the
  // handler; writes charge the shared mutation limiter there
  // (HANDLER_LIMITED_MUTATION_PREFIXES). /api/admin/lessons/* is covered by
  // "/api/admin". Plan: allmd/LESSON_EXPLAINER_PLAN.md.
  "/api/lessons",
] as const;

export const MEMBERSHIP_API_PREFIXES = ["/api/study-rooms/[id]"] as const;

// CBT student surface: public at the edge, gated in-handler by a signed
// room-bound participant JWT. Checked before role/authenticated prefixes.
// Contest share read: unauthenticated, returns only SANITIZED result data for a
// revocable opt-in slug (no answers/PII) — the growth-loop referral surface.
// Native-app session endpoints (login/OTP/refresh/logout): no session exists
// yet; each handler rate-limits and refuses browser requests
// (V1/NATIVE_APP_API_PLAN.md §2.1).
export const PUBLIC_API_PREFIXES = ["/api/cbt-student", "/api/public/contest-share", "/api/mobile/auth"] as const;

// CBT teacher surface: role-gated to cbt_teacher. Checked before the
// authenticated prefixes (there is no `authenticated` policy on any CBT
// surface — that is what enforces the mutual-lockout invariant).
export const ROLE_API_PREFIXES = [
  { prefix: "/api/cbt", roles: ["cbt_teacher"] as UserRole[] },
] as const;

export const PUBLIC_APP_PATHS = [
  "/",
  // Origin NOW guardian consent landing page (link from the consent email).
  "/now/consent",
  "/auth",
  "/auth/refresh",
  // App → browser link-out confirmation page (spec 01-auth.md §A4): the
  // browser has no session yet; the page only peeks the one-time token.
  "/auth/handoff",
  "/role-selection",
  "/explore",
  "/premium",
  "/terms-and-conditions",
  "/privacy-policy",
  "/childrens-policy",
  "/refund-policy",
  "/return-policy",
  "/shipping-policy",
  "/faq",
  "/founders",
  // SEO crawl files (generated by src/app/robots.ts and src/app/sitemap.ts) —
  // must be reachable by search-engine bots with no session.
  "/robots.txt",
  "/sitemap.xml",
  // Google Search Console HTML-file verification (public/…) — Google fetches
  // it logged-out, so it must bypass the auth middleware.
  "/google04973042719594b9.html",
  // llms.txt — AI-assistant discovery file; fetched logged-out.
  "/llms.txt",
  // Play-required public account-deletion page (deletion API itself is
  // authenticated; the page must be reachable logged-out — plan §5.6).
  "/account/delete",
  // CBT teacher OTP login page — public so allowlisted teachers can reach it.
  "/cbt/login",
  // Offline layer (plan §6): the middleware matcher doesn't exclude .js/.html
  // public files, so the service-worker script and its precached fallback
  // page must be explicitly public — the worker registers pre-auth, and the
  // fallback is fetched at SW install time with no session attached.
  "/sw.js",
  "/offline.html",
  // Rank Predictor (V1/PERCENTILE_PREDICTOR_PLAN.md §8, §9.1): open to visitors
  // with 2 free checks a day. The page 404s while the rankPredictor flag is off.
  "/rank-predictor",
  // Exam entry pages for search (SEO_APP_DOWNLOAD_NOTES.md): the same tool with
  // one exam pre-selected. Listed one by one; any other slug stays non-public.
  "/rank-predictor/neet",
  "/rank-predictor/jee-main",
  "/rank-predictor/jee-advanced",
  // College finder (plan §11, Q9): logged-out visitors see a short preview and
  // "Create a free account / Log in"; the search API itself is signed-in only
  // (/api/assessments/*). 404s unless rankPredictor and collegeCounselling are on.
  "/rank-predictor/colleges",
] as const;

// `/cbt/r` = student join/test pages, public at the edge (participant-token
// gated in-handler). Public is checked before the `/cbt` role prefix, so the
// student surface stays reachable under the role-gated `/cbt` tree.
// `/contest/share/<slug>` is the public shared-result page (checked BEFORE the
// authenticated `/contest` prefix, so a logged-out visitor can view it).
export const PUBLIC_APP_PREFIXES = ["/videos", "/cbt/r", "/contest/share"] as const;

export const AUTHENTICATED_APP_PREFIXES = [
  "/dashboard",
  "/tests",
  "/ogcode",
  "/contest",
  "/leaderboard",
  "/milestones",
  "/profile",
  "/study-corner",
  "/study-rooms",
  "/tasks",
  "/pomodoro",
  "/dpp",
  "/doubt-solver",
  "/graphs",
  "/onboarding",
  "/books",
  "/teacher",
  "/marketplace",
  "/connect",
  "/u",
  "/social",
  // Coming-Soon destinations for features the 2026-09-21 home mockup puts in
  // the chrome before they exist. Authenticated like every other app page:
  // without an entry here they fall through to `unconfigured` and bounce the
  // student to /auth. See V1/HOME_REDESIGN_PLAN.md §4.
  "/snap-solve",
  "/mindmaps",
  // Origin Notes student page (V1/NOTES_PLAN.md). The page itself 404s while
  // the `notes` flag is off.
  "/notes",
  // Origin NOW pages (wallet, store, solver shift screen + dashboard, live
  // room). Plan: V1/ORIGIN_NOW_PLAN.md.
  "/now",
  // Student messaging (inbox + threads). The pages redirect while the
  // studentMessaging flag is off.
  "/messages",
  // Lesson explainer pages (catalog + player). The page 404s while the
  // `lessons` flag is off. Plan: allmd/LESSON_EXPLAINER_PLAN.md.
  "/learn",
] as const;

export const ROLE_APP_PREFIXES = [
  { prefix: "/admin", roles: ["admin"] as UserRole[] },
  { prefix: "/cbt", roles: ["cbt_teacher"] as UserRole[] },
] as const;

export function normalizePathname(pathname: string): string {
  return pathname === "/" ? pathname : pathname.replace(/\/+$/u, "");
}

/**
 * The login page an unauthenticated user should be sent to for a protected app
 * path. CBT teachers authenticate via the OTP page (/cbt/login), never the main
 * password form (/auth) — they have no password and handleLogin rejects the
 * cbt_teacher role. Everything else uses /auth.
 */
export function loginPathForTarget(pathname: string): string {
  if (pathname === "/cbt/login") return "/auth"; // public in practice; never self-redirect
  return pathname === "/cbt" || pathname.startsWith("/cbt/") ? "/cbt/login" : "/auth";
}

function pathMatchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isRoomScopedApi(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  return parts[0] === "api" && parts[1] === "study-rooms" && Boolean(parts[2]);
}

export function getApiRoutePolicy(rawPathname: string): RoutePolicy {
  const pathname = normalizePathname(rawPathname);
  if (!pathname.startsWith("/api/")) {
    return { kind: "unconfigured" };
  }
  if ((PUBLIC_API_PATHS as readonly string[]).includes(pathname)) {
    return { kind: "public" };
  }
  if (INTERNAL_API_PREFIXES.some((prefix) => pathMatchesPrefix(pathname, prefix))) {
    return { kind: "internal", tokenName: "INTERNAL_CRON_TOKEN" };
  }
  if (PUBLIC_API_PREFIXES.some((prefix) => pathMatchesPrefix(pathname, prefix))) {
    return { kind: "public" };
  }
  if (isRoomScopedApi(pathname)) {
    return { kind: "membership" };
  }
  for (const entry of ROLE_API_PREFIXES) {
    if (pathMatchesPrefix(pathname, entry.prefix)) {
      return { kind: "role", roles: [...entry.roles] };
    }
  }
  if (AUTHENTICATED_API_PREFIXES.some((prefix) => pathMatchesPrefix(pathname, prefix))) {
    return { kind: "authenticated" };
  }
  return { kind: "unconfigured" };
}

export function getAppRoutePolicy(rawPathname: string): RoutePolicy {
  const pathname = normalizePathname(rawPathname);
  if (pathname.startsWith("/api/")) {
    return getApiRoutePolicy(pathname);
  }
  if ((PUBLIC_APP_PATHS as readonly string[]).includes(pathname)) {
    return { kind: "public" };
  }
  if (PUBLIC_APP_PREFIXES.some((prefix) => pathMatchesPrefix(pathname, prefix))) {
    return { kind: "public" };
  }
  for (const entry of ROLE_APP_PREFIXES) {
    if (pathMatchesPrefix(pathname, entry.prefix)) {
      return { kind: "role", roles: [...entry.roles] };
    }
  }
  if (AUTHENTICATED_APP_PREFIXES.some((prefix) => pathMatchesPrefix(pathname, prefix))) {
    return { kind: "authenticated" };
  }
  return { kind: "unconfigured" };
}

export function isKnownApiRouteFile(routeFile: string): boolean {
  const normalized = routeFile.replace(/\\/g, "/");
  const marker = "/src/app/api/";
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex === -1 || !normalized.endsWith("/route.ts")) {
    return false;
  }

  const routePattern = `/api/${normalized
    .slice(markerIndex + marker.length, -"/route.ts".length)
    .replace(/\/\[\.\.\.slug\]$/u, "")
    .replace(/\/\[id\](?=\/|$)/u, "/[id]")}`;

  if (routePattern === "/api/users") return true;
  if (routePattern === "/api/study-rooms") return true;
  if (routePattern.startsWith("/api/study-rooms/[id]")) return true;
  if (routePattern.startsWith("/api/internal")) return true;

  return getApiRoutePolicy(routePattern).kind !== "unconfigured";
}

export function isKnownAppPageFile(pageFile: string): boolean {
  const normalized = pageFile.replace(/\\/g, "/");
  const marker = "/src/app/";
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex === -1 || !normalized.endsWith("/page.tsx")) {
    return false;
  }
  const routePattern =
    "/" +
    normalized
      .slice(markerIndex + marker.length, -"/page.tsx".length)
      .replace(/\/\[id\]/gu, "/[id]")
      .replace(/\/\[\.\.\.[^\]]+\]/gu, "");
  return getAppRoutePolicy(routePattern === "/" ? "/" : routePattern).kind !== "unconfigured";
}
