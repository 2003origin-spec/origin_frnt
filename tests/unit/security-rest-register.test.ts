/**
 * Security audit 03/12/2026 item 8 (+ review 08/12/2026 N2): the public
 * POST /api/users/register created accounts with no email check, so an
 * attacker could pre-register a victim's email and keep password access after
 * the victim later signed in with Google. It now needs a verified email code.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createPostgresPoolConfig } from "../../src/server/postgres-config";

type G = Record<string, unknown>;
const g = globalThis as unknown as G;

test("REST register refuses an email that holds no verified code", async () => {
  const queries: string[] = [];
  const url = "postgres://fake:fake@127.0.0.1:1/fake_register";
  process.env.USER_DATABASE_URL = url;
  g.__originUserPool = {
    query: async (text: string) => {
      queries.push(text);
      return { rows: [], rowCount: 0 }; // no verified code for this email
    },
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => undefined }),
    end: async () => undefined,
  };
  g.__originUserPoolConnectionString = createPostgresPoolConfig(url, 25).connectionString;
  g.__originOtpSchemaEnsured = true;

  const { handleUsersRequest } = await import("../../src/legacy/users");
  const payload = {
    email: `victim-${Date.now()}@example.test`,
    password: "attacker-pass-123",
    name: "Victim",
    mobile: "9876543210",
    state: "Karnataka",
    role: "student",
  };
  const request = new Request("http://localhost/api/users/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const response = await handleUsersRequest("POST", ["register"], request, payload);
  assert.equal(response.status, 400);
  assert.match(JSON.stringify(await response.json()), /Email verification required/);
  assert.ok(queries.some((q) => /FROM app\.otps/.test(q)), "the verified-code check ran");
  assert.ok(!queries.some((q) => /INSERT INTO (app\.)?(origin_)?users/i.test(q)), "no account row written");
});

test("register refuses passwords shorter than 8 characters (N9)", async () => {
  const { handleRegister } = await import("../../src/legacy/users");
  for (const password of ["a", "1234567", "x".repeat(129)]) {
    const response = await handleRegister({
      email: `short-${Date.now()}@example.test`,
      password,
      name: "Student",
      mobile: "9876543210",
      state: "Karnataka",
      role: "student",
    });
    assert.equal(response.status, 400, password.slice(0, 10));
    assert.match(JSON.stringify(await response.json()), /8 to 128 characters/);
  }
});
