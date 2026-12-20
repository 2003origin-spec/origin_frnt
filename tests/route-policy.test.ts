import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  PUBLIC_API_PATHS,
  PUBLIC_APP_PATHS,
  getApiRoutePolicy,
  getAppRoutePolicy,
  isKnownApiRouteFile,
  isKnownAppPageFile,
  loginPathForTarget,
} from "../src/server/route-policy";

const root = new URL("..", import.meta.url).pathname;

function walkFiles(dir: string, predicate: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      out.push(...walkFiles(path, predicate));
    } else if (predicate(path)) {
      out.push(path);
    }
  }
  return out;
}

test("all API route handlers are covered by explicit route policy", () => {
  const routes = walkFiles(join(root, "src/app/api"), (file) => file.endsWith("/route.ts"));
  const uncovered = routes.filter((route) => !isKnownApiRouteFile(route));
  assert.deepEqual(uncovered, []);
});

test("all app page sections are covered by public/authenticated/admin route policy", () => {
  const pages = walkFiles(join(root, "src/app"), (file) => file.endsWith("/page.tsx"))
    // `/dev/*` is a dev-only sandbox (mascot tuning) reachable only via the
    // NODE_ENV!=="production" bypass in middleware.ts; in production it has no
    // policy and is redirected to /auth. Removed before ship — see MASCOT_3D_PLAN.md.
    .filter((page) => !page.includes("/src/app/dev/"));
  const uncovered = pages.filter((page) => !isKnownAppPageFile(page));
  assert.deepEqual(uncovered, []);
});

test("contest share is public (page + sanitized read); attempt surfaces stay authenticated", () => {
  // The opt-in, revocable, sanitized shared-result page + its read are public.
  assert.equal(getAppRoutePolicy("/contest/share/abc123").kind, "public");
  assert.equal(getApiRoutePolicy("/api/public/contest-share/abc123").kind, "public");
  // Regression: the rest of the contest surface must remain authenticated.
  assert.equal(getAppRoutePolicy("/contest/c1/play").kind, "authenticated");
  assert.equal(getAppRoutePolicy("/contest/c1/result").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/contest/submit").kind, "authenticated");
});

test("N21: every /api/internal/* route is bearer-gated (`internal`), which is what makes the middleware CSRF exemption safe", () => {
  // middleware.ts skips the CSRF double-submit check for /api/internal/*
  // because those callers (QStash, Vercel Cron, ops scripts) have no session
  // cookie and are authenticated by INTERNAL_CRON_TOKEN / CRON_SECRET instead.
  // That is only sound while nothing under /api/internal/ is reachable with a
  // session. The one non-`internal` path is the observability drain receiver,
  // which is `public` and verifies Vercel's HMAC body signature in-handler.
  const internalRoutes = walkFiles(join(root, "src/app/api/internal"), (file) => file.endsWith("/route.ts")).map(
    (file) => file.slice(join(root, "src/app").length).replace(/\/route\.ts$/, ""),
  );
  assert.ok(internalRoutes.length > 0);
  for (const path of internalRoutes) {
    const policy = getApiRoutePolicy(path);
    if (path === "/api/internal/observability/drain" || path === "/api/internal/lessons/worker") {
      assert.equal(policy.kind, "public", path);
      continue;
    }
    assert.deepEqual(policy, { kind: "internal", tokenName: "INTERNAL_CRON_TOKEN" }, path);
  }
  // The two routes the CSRF gate was blocking (POST-only, bearer-authenticated).
  assert.equal(getApiRoutePolicy("/api/internal/now/timer").kind, "internal");
  assert.equal(getApiRoutePolicy("/api/internal/rooms/drain").kind, "internal");
  // Nothing session-authenticated may ever sit under the exempted prefix.
  for (const path of internalRoutes) {
    assert.notEqual(getApiRoutePolicy(path).kind, "authenticated", path);
    assert.notEqual(getApiRoutePolicy(path).kind, "role", path);
  }
});

test("future API routes are denied by default", () => {
  assert.equal(getApiRoutePolicy("/api/new-feature").kind, "unconfigured");
  assert.equal(getAppRoutePolicy("/new-feature").kind, "unconfigured");
});

test("public API allowlist is limited to health, auth entrypoints, the drain receiver, the payment webhooks, landing-page public data, the mobile shell endpoints, and the Origin NOW guardian-consent link", () => {
  assert.deepEqual([...PUBLIC_API_PATHS].sort(), [
    "/api/connect/webhook",
    "/api/health",
    "/api/internal/lessons/worker",
    "/api/internal/observability/drain",
    "/api/mobile/config",
    "/api/mobile/link-out/consume",
    // Guardian opening the consent email has no Origin session; the single-use
    // token is the credential (V1/ORIGIN_NOW_PLAN.md, build step 4).
    "/api/now/consent/confirm",
    "/api/now/consent/preview",
    "/api/payments/webhook",
    "/api/pricing",
    "/api/public/activity-feed",
    "/api/public/demo-solve",
    "/api/public/live-stats",
    // Rank Predictor: the handler verifies the JWT itself (Stage 2: signed-in
    // only; Stage 3: 2 free checks a day). V1/PERCENTILE_PREDICTOR_PLAN.md §7.1.
    "/api/public/rank-predictor",
    "/api/subscriptions/webhook",
    "/api/users/google-login",
    "/api/users/login",
    "/api/users/register",
    "/api/users/token/refresh",
  ]);
});

test("mobile shell endpoints: config + handoff consumption are public, everything else authenticated", () => {
  // Config is fetched pre-auth at app cold start; handoff consumption runs in
  // an external browser with no session cookie (the one-time token is the
  // credential, verified in-handler). See ANDROID_HYBRID_APP_PLAN.md §5.
  assert.equal(getApiRoutePolicy("/api/mobile/config").kind, "public");
  assert.equal(getApiRoutePolicy("/api/mobile/link-out/consume").kind, "public");
  assert.equal(getApiRoutePolicy("/api/mobile/link-out").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/mobile/push-tokens").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/mobile").kind, "authenticated");
  // Contest student surface is authenticated; admin contest rides /api/admin.
  assert.equal(getApiRoutePolicy("/api/contest/answers").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/contest/result").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/contest/leaderboard").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/admin/contest").kind, "authenticated");
  // Contest internal cron rides /api/internal (INTERNAL_CRON_TOKEN).
  assert.equal(getApiRoutePolicy("/api/internal/contest/publish-results").kind, "internal");
  // The /contest app pages are authenticated.
  assert.equal(getAppRoutePolicy("/contest/abc/play").kind, "authenticated");
});

test("Rail-A payment routes expose only the HMAC webhook publicly", () => {
  assert.equal(getApiRoutePolicy("/api/payments/webhook").kind, "public");
  assert.equal(getApiRoutePolicy("/api/payments/checkout").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/payments/verify").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/payments/orders").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/payments/coupon/validate").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/payments").kind, "authenticated");
  assert.deepEqual(getApiRoutePolicy("/api/internal/payments/dispatch"), {
    kind: "internal",
    tokenName: "INTERNAL_CRON_TOKEN",
  });
  assert.deepEqual(getApiRoutePolicy("/api/internal/payments/drain"), {
    kind: "internal",
    tokenName: "INTERNAL_CRON_TOKEN",
  });
  assert.deepEqual(getApiRoutePolicy("/api/internal/payments/reconcile"), {
    kind: "internal",
    tokenName: "INTERNAL_CRON_TOKEN",
  });
  assert.equal(getApiRoutePolicy("/api/admin/payments/refund").kind, "authenticated");
});

test("the admin money surface is admin-session only — never public, never internal", () => {
  // Phase 8 added two read endpoints over the money ledger. They ride the
  // existing /api/admin authenticated prefix and enforce requireRole(["admin"])
  // in-handler; asserting it here means a future prefix reshuffle that made the
  // revenue ledger or its CSV export reachable without a session fails loudly.
  for (const path of [
    "/api/admin/payments",
    "/api/admin/payments/summary",
    "/api/admin/payments/refund",
  ]) {
    assert.equal(getApiRoutePolicy(path).kind, "authenticated", path);
    assert.ok(!(PUBLIC_API_PATHS as readonly string[]).includes(path), path);
  }
  const adminRoutes = ["src/app/api/admin/payments/route.ts", "src/app/api/admin/payments/summary/route.ts"];
  for (const file of adminRoutes) {
    const source = readFileSync(join(root, file), "utf8");
    assert.match(source, /requireRole\(request, \["admin"\]\)/, file);
  }
});

test("the payments cron endpoints are internal-only and never student-reachable", () => {
  // Every one of these can grant entitlement or move money as a side effect, so
  // the bearer-token policy is the whole security boundary.
  for (const path of [
    "/api/internal/payments/drain",
    "/api/internal/payments/dispatch",
    "/api/internal/payments/reconcile",
    "/api/internal/payments/health",
    "/api/internal/connect-jobs/drain",
  ]) {
    assert.deepEqual(getApiRoutePolicy(path), { kind: "internal", tokenName: "INTERNAL_CRON_TOKEN" }, path);
    assert.ok(!(PUBLIC_API_PATHS as readonly string[]).includes(path), path);
  }
});

test("auth refresh page route is public for expired access-cookie recovery", () => {
  assert.equal(getAppRoutePolicy("/auth/refresh").kind, "public");
  assert.ok((PUBLIC_APP_PATHS as readonly string[]).includes("/auth/refresh"));
});

test("link-out handoff confirmation page is public (spec 01-auth.md A4)", () => {
  assert.equal(getAppRoutePolicy("/auth/handoff").kind, "public");
  assert.ok((PUBLIC_APP_PATHS as readonly string[]).includes("/auth/handoff"));
  assert.ok(isKnownAppPageFile("/repo/new-frontend/src/app/auth/handoff/page.tsx"));
});

test("service-worker script and offline fallback are public (offline layer, plan §6)", () => {
  // The worker registers pre-auth for every visitor, and /offline.html is
  // fetched at SW install with no session — an auth redirect would corrupt
  // the precache with the login page.
  assert.equal(getAppRoutePolicy("/sw.js").kind, "public");
  assert.equal(getAppRoutePolicy("/offline.html").kind, "public");
});

test("SEO crawl files (robots.txt, sitemap.xml) are public for bots", () => {
  // Search-engine + AI crawlers hit these with no session; an auth redirect
  // would break indexing.
  assert.equal(getAppRoutePolicy("/robots.txt").kind, "public");
  assert.equal(getAppRoutePolicy("/sitemap.xml").kind, "public");
  assert.equal(getAppRoutePolicy("/llms.txt").kind, "public");
});

test("route handlers do not import low-level JWT primitives directly", () => {
  const routes = walkFiles(join(root, "src/app/api"), (file) => file.endsWith("/route.ts"));
  const offenders = routes.filter((route) => readFileSync(route, "utf8").includes("@/server/auth-jwt"));
  assert.deepEqual(offenders, []);
});

test("known protected policies classify role and room-scoped routes", () => {
  assert.deepEqual(getAppRoutePolicy("/admin/users"), { kind: "role", roles: ["admin"] });
  assert.equal(getApiRoutePolicy("/api/study-rooms/room_1/messages").kind, "membership");
  assert.equal(getApiRoutePolicy("/api/origin-ai/chat").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/ai-access/me").kind, "authenticated");
  assert.equal(getApiRoutePolicy("/api/internal/refresh-catalog").kind, "internal");
  assert.equal(getAppRoutePolicy("/videos/Instant-Doubt-Resolution.mp4").kind, "public");
  assert.equal(getAppRoutePolicy("/books/12/Biology/Chapter%201.pdf").kind, "authenticated");
});

test("CBT surfaces classify as role/public per the mutual-lockout design", () => {
  // Teacher app + API: role-gated to cbt_teacher (no `authenticated` policy on
  // any CBT surface — that is what locks cbt_teacher out of every Origin route
  // and every other role out of /cbt).
  assert.deepEqual(getAppRoutePolicy("/cbt"), { kind: "role", roles: ["cbt_teacher"] });
  assert.deepEqual(getApiRoutePolicy("/api/cbt/health"), { kind: "role", roles: ["cbt_teacher"] });
  assert.deepEqual(getApiRoutePolicy("/api/cbt/rooms"), { kind: "role", roles: ["cbt_teacher"] });
  // Participation quota: the teacher-facing endpoint inherits the same role
  // prefix, so the feature needed no route-policy edit. Asserted, not assumed.
  assert.deepEqual(getApiRoutePolicy("/api/cbt/quota"), { kind: "role", roles: ["cbt_teacher"] });
  // Public exceptions inside the role-gated /cbt app tree.
  assert.equal(getAppRoutePolicy("/cbt/login").kind, "public");
  assert.equal(getAppRoutePolicy("/cbt/r/abcd1234").kind, "public");
  // Student API surface: public at the edge, participant-token gated in-handler.
  assert.equal(getApiRoutePolicy("/api/cbt-student/health").kind, "public");
  assert.equal(getApiRoutePolicy("/api/cbt-student/join").kind, "public");
  // The student prefix must NOT be swallowed by the /api/cbt role prefix.
  assert.notDeepEqual(getApiRoutePolicy("/api/cbt-student/join"), { kind: "role", roles: ["cbt_teacher"] });
  // Admin CBT rides the existing authenticated /api/admin prefix + requireAdmin.
  assert.equal(getApiRoutePolicy("/api/admin/cbt/teachers").kind, "authenticated");
});

test("unauthenticated /cbt visits redirect to the CBT OTP login, not the password /auth", () => {
  // Role-gated CBT teacher surfaces → the OTP page.
  assert.equal(loginPathForTarget("/cbt"), "/cbt/login");
  assert.equal(loginPathForTarget("/cbt/rooms"), "/cbt/login");
  assert.equal(loginPathForTarget("/cbt/rooms/cbtroom_123"), "/cbt/login");
  assert.equal(loginPathForTarget("/cbt/questions"), "/cbt/login");
  // The OTP page itself must never self-redirect.
  assert.equal(loginPathForTarget("/cbt/login"), "/auth");
  // Everything else keeps the main password login.
  assert.equal(loginPathForTarget("/teacher"), "/auth");
  assert.equal(loginPathForTarget("/dashboard"), "/auth");
  assert.equal(loginPathForTarget("/admin"), "/auth");
  // A path merely containing "cbt" but not under /cbt must not match.
  assert.equal(loginPathForTarget("/cbtx"), "/auth");
});

test("Rank Predictor: page public (exact path), college finder authenticated, API public (plan §8, T4.17)", () => {
  assert.equal(getAppRoutePolicy("/rank-predictor").kind, "public");
  assert.ok((PUBLIC_APP_PATHS as readonly string[]).includes("/rank-predictor"));
  assert.equal(getAppRoutePolicy("/rank-predictor/colleges").kind, "public");
  assert.equal(getApiRoutePolicy("/api/assessments/counselling/search").kind, "authenticated");
  assert.equal(getAppRoutePolicy("/rank-predictor/anything-else").kind, "unconfigured");
  assert.equal(getApiRoutePolicy("/api/public/rank-predictor").kind, "public");
});

test("Rank Predictor exam pages: exactly the three exam slugs are public", () => {
  for (const slug of ["neet", "jee-main", "jee-advanced"]) {
    assert.equal(getAppRoutePolicy(`/rank-predictor/${slug}`).kind, "public", slug);
    assert.equal(getAppRoutePolicy(`/rank-predictor/${slug}/`).kind, "public", `${slug}/`);
  }
  assert.equal(getAppRoutePolicy("/rank-predictor/jee").kind, "unconfigured");
  assert.equal(getAppRoutePolicy("/rank-predictor/neet/extra").kind, "unconfigured");
});

test("Study Music: student API authenticated (role + flag in handler), admin API + page admin-gated, never public", () => {
  for (const path of ["/api/music", "/api/music/tracks", "/api/music/tracks/0b0e2c1e-1111-4111-8111-111111111111/url", "/api/music/prefs", "/api/music/listen"]) {
    assert.equal(getApiRoutePolicy(path).kind, "authenticated", path);
  }
  assert.equal(getApiRoutePolicy("/api/mobile/music/tracks").kind, "authenticated");
  assert.notEqual(getApiRoutePolicy("/api/admin/music/presign").kind, "public");
  assert.notEqual(getApiRoutePolicy("/api/admin/music/tracks").kind, "public");
  assert.ok(!(PUBLIC_API_PATHS as readonly string[]).some((p) => p.includes("music")));
  assert.equal(getAppRoutePolicy("/admin/music").kind, getAppRoutePolicy("/admin/announcements").kind);
});
