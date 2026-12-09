import { NextResponse, type NextRequest } from "next/server";

import { badRequest, getSlugSegments, parseJsonBody } from "@/server/http";
import { handleUsersRequest } from "@/server/users";
import { resolveTokenToUser, revokeRefreshSession } from "@/server/auth";
import { deleteAccountForUser } from "@/server/account-deletion";
import {
  ACCESS_COOKIE_NAME,
  ACCESS_FINGERPRINT_COOKIE_NAME,
  COOKIE_OPTS_ACCESS,
  COOKIE_OPTS_ACCESS_FINGERPRINT,
  COOKIE_OPTS_CSRF,
  COOKIE_OPTS_REFRESH,
  CSRF_COOKIE_NAME,
  createCsrfToken,
  REFRESH_COOKIE_NAME,
  refreshCookieOptions,
} from "@/server/auth-cookies";
import { normalizeAuthClientKind, resolveAuthClientKind } from "@/server/auth-client-kind";
import { authLimiter, generalLimiter, refreshLimiter, checkRateLimit } from "@/lib/rate-limit";
import { loginAccountKey, loginGate, shouldCountLoginFailure } from "@/server/auth-login-gate";

type RouteContext = {
  params: Promise<{ slug?: string[] }>;
};

/**
 * Mirror access + refresh tokens from the JSON response body into HttpOnly
 * cookies so that Server Components and proxy can read them without
 * touching localStorage.
 *
 * The refresh cookie's maxAge must match the session row's lifetime: the
 * Android shell's WebView evicts the cookie on its own maxAge, so a 7-day
 * cookie on a 10-year android row silently logs the app user out on day 8.
 */
async function withAuthCookies(response: Response, request: NextRequest): Promise<NextResponse> {
  let data: Record<string, unknown>;
  try {
    data = await response.clone().json();
  } catch {
    return response as NextResponse;
  }

  const access = typeof data.access === "string" ? data.access : null;
  const refresh = typeof data.refresh === "string" ? data.refresh : null;
  const accessFingerprint = typeof data.accessFingerprint === "string" ? data.accessFingerprint : null;

  if (!access || !accessFingerprint) return response as NextResponse;

  // Session kind: from the handler's body (sourced from the stored row on
  // refresh, from the UA on login) — fall back to this request's UA only if a
  // handler forgot to include it.
  const clientKind =
    typeof data.clientKind === "string"
      ? normalizeAuthClientKind(data.clientKind)
      : resolveAuthClientKind(request.headers.get("user-agent"));

  const publicData = { ...data };
  delete publicData.access;
  delete publicData.refresh;
  delete publicData.accessFingerprint;
  delete publicData.clientKind;
  const cookied = NextResponse.json(publicData, { status: response.status });
  cookied.cookies.set(ACCESS_COOKIE_NAME, access, COOKIE_OPTS_ACCESS);
  cookied.cookies.set(ACCESS_FINGERPRINT_COOKIE_NAME, accessFingerprint, COOKIE_OPTS_ACCESS_FINGERPRINT);
  if (refresh) {
    cookied.cookies.set(REFRESH_COOKIE_NAME, refresh, refreshCookieOptions(clientKind));
  }
  cookied.cookies.set(CSRF_COOKIE_NAME, createCsrfToken(), COOKIE_OPTS_CSRF);
  return cookied;
}

function withClearedAuthCookies(response: NextResponse): NextResponse {
  response.cookies.set(ACCESS_COOKIE_NAME, "", { ...COOKIE_OPTS_ACCESS, maxAge: 0 });
  response.cookies.set(ACCESS_FINGERPRINT_COOKIE_NAME, "", { ...COOKIE_OPTS_ACCESS_FINGERPRINT, maxAge: 0 });
  response.cookies.set(REFRESH_COOKIE_NAME, "", { ...COOKIE_OPTS_REFRESH, maxAge: 0 });
  response.cookies.set(CSRF_COOKIE_NAME, "", { ...COOKIE_OPTS_CSRF, maxAge: 0 });
  return response;
}

async function dispatch(method: string, request: NextRequest, context: RouteContext) {
  const params = await context.params;
  const slug = getSlugSegments(params);

  const ip = request.headers.get("x-forwarded-for") ?? "unknown";
  const isRefreshEndpoint = method === "POST" && slug[0] === "token" && slug[1] === "refresh";
  const isAuthEndpoint =
    method === "POST" &&
    (slug[0] === "login" || slug[0] === "register" || slug[0] === "google-login");

  // Refresh tokens are high-entropy HttpOnly cookies. Do not put routine
  // access-token renewal behind the tight login/register limiter; otherwise
  // bursts across tabs can look like expired sessions on the client. It still
  // gets a generous per-IP flood cap (refresh does a session DB lookup and is
  // public + CSRF-exempt). Incident mode is not honored here — a lockdown must
  // not lock users out of session renewal.
  if (isRefreshEndpoint) {
    const limited = await checkRateLimit(refreshLimiter, `ip:${ip}`, { honorIncidentMode: false });
    if (limited) return limited;
  } else if (isAuthEndpoint) {
    // Login CSRF guard (security audit 03/12/2026): these routes are exempt
    // from the CSRF token check, so a page on another site could post a
    // text/plain form here and sign the visitor into the attacker's account.
    // Requiring a JSON content type forces a CORS preflight, which fails
    // cross-site. Nothing of ours calls these routes without JSON.
    const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return NextResponse.json({ detail: "Invalid content type." }, { status: 415 });
    }
    const limited = await checkRateLimit(authLimiter, ip);
    if (limited) return limited;
  } else {
    const userId = request.headers.get("x-origin-user-id") ?? ip;
    const limited = await checkRateLimit(generalLimiter, userId);
    if (limited) return limited;
  }

  // Logout — handled here, no users.ts involvement needed
  if (method === "POST" && slug[0] === "logout") {
    await revokeRefreshSession(request.cookies.get(REFRESH_COOKIE_NAME)?.value);
    const res = NextResponse.json({ ok: true });
    return withClearedAuthCookies(res);
  }

  // Account deletion (Play-required; ANDROID_HYBRID_APP_PLAN.md §5.6).
  // Auth = the session itself; intent = the user re-typing their email.
  // Anonymizes in place, revokes sessions + push tokens, then clears cookies.
  if (method === "POST" && slug[0] === "account" && slug[1] === "delete") {
    const limited = await checkRateLimit(authLimiter, `account-delete:${ip}`);
    if (limited) return limited;

    const user = await resolveTokenToUser(request);
    if (!user) {
      return NextResponse.json({ detail: "Authentication required." }, { status: 401 });
    }

    let body: Record<string, unknown> = {};
    try {
      body = await parseJsonBody<Record<string, unknown>>(request);
    } catch {
      return badRequest("Invalid JSON body.");
    }
    const confirmEmail = typeof body.confirmEmail === "string" ? body.confirmEmail.trim() : "";
    if (confirmEmail.toLowerCase() !== user.email.toLowerCase()) {
      return badRequest("Type your account email exactly to confirm deletion.");
    }

    const result = await deleteAccountForUser(user.id);
    const res = NextResponse.json(result);
    return withClearedAuthCookies(res);
  }

  let payload: Record<string, unknown> = {};
  if (method !== "GET" && method !== "DELETE") {
    try {
      payload = await parseJsonBody<Record<string, unknown>>(request);
    } catch {
      return badRequest("Invalid JSON body.");
    }
  }

  // REST password login shares the Server Actions' brute-force gate, so the
  // per-account lockout cannot be sidestepped by calling this route instead.
  const isPasswordLogin = method === "POST" && slug.length === 1 && slug[0] === "login";
  const gateIp = ip.split(",")[0]?.trim() || "unknown";
  const gateAccountKey = isPasswordLogin ? loginAccountKey(payload.email) : "";
  if (isPasswordLogin) {
    const gated = await loginGate.gate(gateIp, gateAccountKey);
    if (gated) return NextResponse.json({ detail: gated.message }, { status: gated.status });
  }

  const response = await handleUsersRequest(method, slug, request, payload);

  if (isPasswordLogin && shouldCountLoginFailure({ ok: response.ok, status: response.status })) {
    await loginGate.recordFailure(gateIp, gateAccountKey);
  }

  // Auth endpoints: mirror tokens into HttpOnly cookies
  const isLogin = method === "POST" && slug[0] === "login";
  const isRegister = method === "POST" && slug[0] === "register";
  const isGoogleLogin = method === "POST" && slug[0] === "google-login";
  const isRefresh = method === "POST" && slug[0] === "token" && slug[1] === "refresh";

  if ((isLogin || isRegister || isGoogleLogin || isRefresh) && response.ok) {
    return withAuthCookies(response, request);
  }

  // A hard refresh failure (revoked/deleted account or a dead session) must clear
  // the stale HttpOnly cookies. Otherwise the edge access JWT stays signature-
  // valid until it expires and the browser loops between /auth and the user's
  // home, and no other account can log in. 503 = transient DB hiccup → keep them.
  if (isRefresh && (response.status === 401 || response.status === 403)) {
    const data = await response.clone().json().catch(() => ({}));
    return withClearedAuthCookies(NextResponse.json(data, { status: response.status }));
  }

  return response;
}

export async function GET(request: NextRequest, context: RouteContext) {
  return dispatch("GET", request, context);
}
export async function POST(request: NextRequest, context: RouteContext) {
  return dispatch("POST", request, context);
}
export async function PATCH(request: NextRequest, context: RouteContext) {
  return dispatch("PATCH", request, context);
}
export async function PUT(request: NextRequest, context: RouteContext) {
  return dispatch("PUT", request, context);
}
export async function DELETE(request: NextRequest, context: RouteContext) {
  return dispatch("DELETE", request, context);
}
