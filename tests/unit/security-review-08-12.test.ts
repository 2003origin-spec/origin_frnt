/**
 * Security review 08/12/2026: pure checks for the follow-up fixes.
 * No DB, no Redis.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeCodeInjection } from "@/server/grader-client";
import { createMemoryLimiter, type AppRateLimiter } from "@/lib/rate-limit";
import { createCodeGuessGate } from "@/server/code-guess-gate";
import { cbtResumeLimitKey } from "@/lib/cbt/resume-limit-key";
import { STREAM_SLOT_ACQUIRE_LUA } from "@/server/redis-streams";

test("full-width and other NFKC forms of _ and . are caught before the grader", () => {
  for (const text of [
    "sqrt．＿＿globals＿＿",
    "a＿＿b",
    "sqrt﹍﹍globals",
    "x．name",
    "1 ．real",
  ]) {
    assert.equal(looksLikeCodeInjection(text, true), true, text);
  }
  assert.equal(looksLikeCodeInjection("a＿＿b", false), true);
  // Real maths with Unicode stays allowed.
  for (const text of ["2.5x", "x² + 2x + 1", "√2 / 2", "3π", "−4.5", "x × y"]) {
    assert.equal(looksLikeCodeInjection(text, true), false, text);
  }
});

function gate(now: { t: number }) {
  const network = createMemoryLimiter(20, 86_400_000, { failClosed: true }, () => now.t);
  const account = createMemoryLimiter(60, 86_400_000, { failClosed: true }, () => now.t);
  return createCodeGuessGate({ networkLimiter: network, accountLimiter: account });
}

test("code guesses: only wrong guesses count, and per network", async () => {
  const now = { t: 1_000_000 };
  const g = gate(now);
  const email = "teacher@school.test";
  // Checking (as every attempt does) never spends the budget.
  for (let i = 0; i < 50; i += 1) assert.equal(await g.canGuess("cbt", email, "10.0.0.5"), true);
  // An attacker's 20 wrong guesses lock only their own /24.
  for (let i = 0; i < 20; i += 1) await g.recordWrongGuess("cbt", email, "10.0.0.5");
  assert.equal(await g.canGuess("cbt", email, "10.0.0.99"), false);
  assert.equal(await g.canGuess("cbt", email, "192.168.4.7"), true, "the real user elsewhere is not locked out");
  // Scopes are separate.
  assert.equal(await g.canGuess("otp", email, "10.0.0.5"), true);
});

test("code guesses: the per-email backstop caps guessing spread over networks", async () => {
  const now = { t: 1_000_000 };
  const g = gate(now);
  const email = "a@b.test";
  for (let n = 0; n < 3; n += 1) {
    for (let i = 0; i < 20; i += 1) await g.recordWrongGuess("reset", email, `10.0.${n}.1`);
  }
  assert.equal(await g.canGuess("reset", email, "172.16.0.1"), false);
  now.t += 86_400_001;
  assert.equal(await g.canGuess("reset", email, "172.16.0.1"), true, "a day later the cap is clear");
});

test("code guesses: a limiter read failure denies (fail closed)", async () => {
  const broken: AppRateLimiter = {
    failClosed: true,
    limit: async () => {
      throw new Error("down");
    },
    remaining: async () => {
      throw new Error("down");
    },
    reset: async () => undefined,
  };
  const g = createCodeGuessGate({ networkLimiter: broken, accountLimiter: broken });
  assert.equal(await g.canGuess("otp", "x@y.test", "1.2.3.4"), false);
  await g.recordWrongGuess("otp", "x@y.test", "1.2.3.4"); // never throws
});

test("CBT resume limit key ignores spacing, dashes and case of the room code", () => {
  const base = cbtResumeLimitKey("1.2.3.4", "AB12CD");
  for (const typed of ["ab12cd", "AB 12 CD", "AB-12-CD", " ab-12 cd ", "a b-1 2c-d"]) {
    assert.equal(cbtResumeLimitKey("1.2.3.4", typed), base, typed);
  }
  assert.notEqual(cbtResumeLimitKey("1.2.3.5", "AB12CD"), base);
  assert.equal(cbtResumeLimitKey("1.2.3.4", 123456), "1.2.3.4:123456");
});

test("stream slot acquire is one atomic script (prune, count, add)", () => {
  const steps = ["ZREMRANGEBYSCORE", "ZCARD", "ZADD", "PEXPIRE"].map((cmd) => STREAM_SLOT_ACQUIRE_LUA.indexOf(cmd));
  assert.ok(steps.every((i) => i >= 0));
  assert.deepEqual([...steps].sort((a, b) => a - b), steps, "commands run in order");
});
