import { NextResponse, type NextRequest } from "next/server";

import { refreshAccessToken } from "@/server/auth";
import { isAuthServiceUnavailableError } from "@/server/auth-errors";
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
import { checkRateLimit, refreshLimiter } from "@/lib/rate-limit";
import { safeNext } from "@/lib/safe-next";

const REQUEST_ID_HEADER = "X-Request-Id";

function requestIdFor(request: NextRequest): string {
  return request.headers.get(REQUEST_ID_HEADER) ?? crypto.randomUUID();
}

function withResponseHeaders(response: NextResponse, requestId: string): NextResponse {
  response.headers.set(REQUEST_ID_HEADER, requestId);
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  return response;
}

function withClearedAuthCookies(response: NextResponse): NextResponse {
  response.cookies.set(ACCESS_COOKIE_NAME, "", { ...COOKIE_OPTS_ACCESS, maxAge: 0 });
  response.cookies.set(ACCESS_FINGERPRINT_COOKIE_NAME, "", { ...COOKIE_OPTS_ACCESS_FINGERPRINT, maxAge: 0 });
  response.cookies.set(REFRESH_COOKIE_NAME, "", { ...COOKIE_OPTS_REFRESH, maxAge: 0 });
  response.cookies.set(CSRF_COOKIE_NAME, "", { ...COOKIE_OPTS_CSRF, maxAge: 0 });
  return response;
}

function redirectToAuth(request: NextRequest, requestId: string, next: string): NextResponse {
  const url = new URL("/auth", request.url);
  url.searchParams.set("next", next);
  return withResponseHeaders(withClearedAuthCookies(NextResponse.redirect(url)), requestId);
}

function authServiceUnavailable(requestId: string): NextResponse {
  return withResponseHeaders(
    NextResponse.json(
      { detail: "Session refresh is temporarily unavailable. Please retry in a moment." },
      { status: 503 },
    ),
    requestId,
  );
}

export async function GET(request: NextRequest) {
  const requestId = requestIdFor(request);
  const next = safeNext(request.nextUrl.searchParams.get("next"));
  const refreshToken = request.cookies.get(REFRESH_COOKIE_NAME)?.value;

  if (!refreshToken) {
    return redirectToAuth(request, requestId, next);
  }

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown";
  const limited = await checkRateLimit(refreshLimiter, `ip:${ip}`, { honorIncidentMode: false });
  if (limited) return limited;

  let tokens: Awaited<ReturnType<typeof refreshAccessToken>>;
  try {
    tokens = await refreshAccessToken(refreshToken);
  } catch (error) {
    console.error("[auth-refresh] token refresh failed", error instanceof Error ? error.message : error);
    if (isAuthServiceUnavailableError(error)) {
      return authServiceUnavailable(requestId);
    }
    throw error;
  }

  if (!tokens?.accessToken || !tokens.accessFingerprint) {
    return redirectToAuth(request, requestId, next);
  }

  // Belt and braces: `safeNext` already returns a path-only value, but never
  // let a redirect leave this origin even if that contract regresses.
  let target = new URL(next, request.url);
  if (target.origin !== request.nextUrl.origin) target = new URL("/dashboard", request.url);
  const response = withResponseHeaders(NextResponse.redirect(target), requestId);
  response.cookies.set(ACCESS_COOKIE_NAME, tokens.accessToken, COOKIE_OPTS_ACCESS);
  response.cookies.set(ACCESS_FINGERPRINT_COOKIE_NAME, tokens.accessFingerprint, COOKIE_OPTS_ACCESS_FINGERPRINT);
  if (tokens.refreshToken) {
    // Lifetime follows the stored session's client kind, not this request's UA.
    response.cookies.set(REFRESH_COOKIE_NAME, tokens.refreshToken, refreshCookieOptions(tokens.clientKind));
  }
  response.cookies.set(CSRF_COOKIE_NAME, createCsrfToken(), COOKIE_OPTS_CSRF);
  return response;
}
