/**
 * N6 server part (security review 08/12/2026): after a student signed out of
 * the app, or all their sessions were revoked, the phone kept getting that
 * student's push notifications. Now:
 *  - app logout drops the phone's push token, but only when the refresh token
 *    is genuine (anyone else's push token is left alone);
 *  - revoking all of a user's sessions (password reset, admin force-logout)
 *    drops all their push tokens.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

import { createPostgresPoolConfig } from "../../src/server/postgres-config";

type G = Record<string, unknown>;
const g = globalThis as unknown as G;
type Call = { text: string; params: unknown[] };

function installFakePool(sessionUserId: string | null): Call[] {
  const calls: Call[] = [];
  const url = "postgres://fake:fake@127.0.0.1:1/fake_app_logout";
  process.env.USER_DATABASE_URL = url;
  const query = async (text: string, params: unknown[] = []) => {
    calls.push({ text, params });
    if (/SELECT user_id FROM origin_auth_sessions/.test(text)) {
      return { rows: sessionUserId ? [{ user_id: sessionUserId }] : [], rowCount: sessionUserId ? 1 : 0 };
    }
    return { rows: [], rowCount: 1 };
  };
  g.__originUserPool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
    end: async () => undefined,
  };
  g.__originUserPoolConnectionString = createPostgresPoolConfig(url, 25).connectionString;
  g.__originUserSchemaEnsured = true;
  g.__originDeviceTokensEnsured = true;
  return calls;
}

function logoutRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest("https://www.o3origin.com/api/mobile/auth/logout", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "okhttp/4.12.0 OriginApp/20026" },
    body: JSON.stringify(body),
  });
}

const deviceRevokes = (calls: Call[]) => calls.filter((c) => /UPDATE notif\.device_tokens/.test(c.text));

test("app logout with a genuine refresh token drops that phone's push token", async () => {
  const calls = installFakePool("user_alice");
  const { handleAppAuth } = await import("../../src/server/mobile/app-auth");
  const response = await handleAppAuth(logoutRequest({ refreshToken: "rt_sess1_secretvalue", pushToken: "fcm-phone-1" }), ["logout"]);
  assert.equal(response.status, 200);
  const revokes = deviceRevokes(calls);
  assert.equal(revokes.length, 1);
  assert.deepEqual(revokes[0].params, ["fcm-phone-1", "user_alice"]);
});

test("app logout with a refresh token that does not match leaves push tokens alone", async () => {
  const calls = installFakePool(null);
  const { handleAppAuth } = await import("../../src/server/mobile/app-auth");
  const response = await handleAppAuth(logoutRequest({ refreshToken: "rt_sess1_wrong", pushToken: "fcm-someone-else" }), ["logout"]);
  assert.equal(response.status, 200);
  assert.equal(deviceRevokes(calls).length, 0);
});

test("revoking every session of a user also drops their push tokens", async () => {
  const calls = installFakePool(null);
  const { dbIncrementAuthTokenVersionAndRevokeSessions } = await import("../../src/server/db-users");
  await dbIncrementAuthTokenVersionAndRevokeSessions("user_bob");
  const revokes = deviceRevokes(calls);
  assert.equal(revokes.length, 1);
  assert.deepEqual(revokes[0].params, ["user_bob"]);
});
