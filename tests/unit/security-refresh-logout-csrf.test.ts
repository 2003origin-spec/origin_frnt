import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

// N8 (security review 08/12/2026): the refresh cookie is SameSite=Strict, so a
// cross-site link to /auth/refresh arrives WITHOUT it. That request used to
// clear every auth cookie (a one-click logout from any other site). A missing
// refresh cookie must now just send the user to /auth and leave cookies alone.

test("GET /auth/refresh without a refresh cookie does not clear auth cookies", async () => {
  const { GET } = await import("@/app/auth/refresh/route");
  const request = new NextRequest("https://www.o3origin.com/auth/refresh?next=/dashboard", {
    headers: { cookie: "access=some-access-token" },
  });
  const response = await GET(request);
  assert.equal(response.status, 307);
  assert.match(response.headers.get("location") ?? "", /\/auth\?next=%2Fdashboard$/);
  const setCookies = response.headers.getSetCookie();
  assert.deepEqual(setCookies, [], `expected no Set-Cookie, got ${setCookies.join(" | ")}`);
});
