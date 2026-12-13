/**
 * Security audit 03/12/2026: pure checks for the fixes in this round.
 * No DB, no Redis.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { looksLikeCodeInjection } from "@/server/grader-client";
import { MAX_TASK_FIELD, MAX_TASK_TEXT, taskInputProblem } from "@/server/task-limits";
import { createMemoryLimiter } from "@/lib/rate-limit";

test("code-shaped answers never reach the grader's sympy parser", () => {
  const attacks = [
    "sqrt.__globals__.get(__builtins__.name).get(__import__.name).__call__(os.name).getpid()",
    "a__b + 1",
  ];
  for (const text of attacks) {
    assert.equal(looksLikeCodeInjection(text), true, text);
    assert.equal(looksLikeCodeInjection(text, true), true, text);
  }
  // Attribute access without dunders is refused for formula questions.
  for (const text of ["x.name", "(x).func", "exec(bytes.fromhex(x.name))", "y . real"]) {
    assert.equal(looksLikeCodeInjection(text, true), true, text);
  }
});

test("ordinary answers still go to the grader", () => {
  for (const text of ["2.5x + 1", ".5x", "x/2 + 3.75", "sqrt(x^2+1)", "x = 3", null, ""]) {
    assert.equal(looksLikeCodeInjection(text, true), false, String(text));
  }
  // Prose (non-formula questions) may say "i.e." or "5 N. Then".
  for (const text of ["Force is 5 N. Then the speed rises, i.e. it accelerates.", "use e.g. Newton's law"]) {
    assert.equal(looksLikeCodeInjection(text, false), false, text);
  }
});

test("task fields are size-capped", () => {
  assert.equal(taskInputProblem({ text: "Revise kinematics", due: "2026-12-04" }), null);
  assert.match(taskInputProblem({ text: "x".repeat(MAX_TASK_TEXT + 1) }) ?? "", /at most/);
  assert.equal(taskInputProblem({ text: "x".repeat(MAX_TASK_TEXT) }), null);
  assert.ok(taskInputProblem({ text: "ok", category: "c".repeat(MAX_TASK_FIELD + 1) }));
  assert.ok(taskInputProblem({ text: "ok", due: "d".repeat(4_000_000) }));
});

test("the per-server fallback window still caps a caller", async () => {
  let now = 0;
  const limiter = createMemoryLimiter(3, 60_000, {}, () => now);
  const results: boolean[] = [];
  for (let i = 0; i < 5; i += 1) results.push((await limiter.limit("user:1")).success);
  assert.deepEqual(results, [true, true, true, false, false]);
  assert.equal((await limiter.limit("user:2")).success, true);
  now = 61_000;
  assert.equal((await limiter.limit("user:1")).success, true);
});

// ── Round 2 (03/12/2026): items 9–12 ─────────────────────────────────────────

import { createHash } from "node:crypto";

import {
  FREE_POOL_HASH_CUTOFF,
  isInOgcodeFreePool,
  ogcodeFreePoolSql,
  ogcodeQuestionOpenByScope,
} from "@/server/ogcode-access";
import type { StudentScope } from "@/server/study-scope";
import { toReclaimCandidateView } from "@/lib/cbt/reclaim";
import { isInternalSystemError } from "@/server/internal-error";
import { csvCell } from "@/server/payments/ledger-query";
import { acquireStreamSlot, releaseStreamSlot, STREAM_SLOT_MAX_AGE_MS } from "@/server/redis-streams";

function scopeWith(gate: { enforced: boolean; anyPremium: boolean; subjects: string[] }): StudentScope {
  return { gate } as unknown as StudentScope;
}

test("the free pool is a fixed ~8% slice that filters cannot widen", () => {
  const ids = Array.from({ length: 6000 }, (_, i) => `ogq_${i}`);
  const inPool = ids.filter(isInOgcodeFreePool);
  // Same answer every time, for every caller.
  assert.deepEqual(ids.filter(isInOgcodeFreePool), inPool);
  // ~21/256 of the bank, with room for hash noise.
  assert.ok(inPool.length > 6000 * 0.06 && inPool.length < 6000 * 0.11, String(inPool.length));
  // Node and Postgres agree: first md5 byte below the cutoff.
  for (const id of ids.slice(0, 50)) {
    assert.equal(isInOgcodeFreePool(id), createHash("md5").update(id).digest()[0] < FREE_POOL_HASH_CUTOFF);
  }
  assert.equal(ogcodeFreePoolSql("q.id"), `get_byte(decode(md5(q.id), 'hex'), 0) < ${FREE_POOL_HASH_CUTOFF}`);
});

test("who may open an OG Code question", () => {
  const poolId = Array.from({ length: 500 }, (_, i) => `q${i}`).find(isInOgcodeFreePool)!;
  const lockedId = Array.from({ length: 500 }, (_, i) => `q${i}`).find((id) => !isInOgcodeFreePool(id))!;
  const free = scopeWith({ enforced: true, anyPremium: false, subjects: [] });
  const physicsBuyer = scopeWith({ enforced: true, anyPremium: true, subjects: ["physics"] });
  const gateOff = scopeWith({ enforced: false, anyPremium: true, subjects: [] });

  assert.equal(ogcodeQuestionOpenByScope({ id: poolId, subject: "biology" }, free), true);
  assert.equal(ogcodeQuestionOpenByScope({ id: lockedId, subject: "physics" }, free), false);
  assert.equal(ogcodeQuestionOpenByScope({ id: lockedId, subject: "physics" }, physicsBuyer), true);
  assert.equal(ogcodeQuestionOpenByScope({ id: lockedId, subject: "chemistry" }, physicsBuyer), false);
  assert.equal(ogcodeQuestionOpenByScope({ id: lockedId, subject: "mixed" }, physicsBuyer), true);
  assert.equal(ogcodeQuestionOpenByScope({ id: lockedId, subject: "chemistry" }, gateOff), true);
});

test("the CBT name-match list never carries the full student ID", () => {
  const view = toReclaimCandidateView({
    participantId: "p1",
    studentCode: "CBT-7F3K9Q",
    answeredCount: 12,
    lastSeenAt: null,
  });
  assert.equal(view.studentCodeHint, "9Q");
  assert.equal(JSON.stringify(view).includes("7F3K9Q"), false);
});

test("database and network errors are recognised as internal", () => {
  assert.equal(isInternalSystemError({ severity: "ERROR", code: "23505", message: 'duplicate key "x_pkey"' }), true);
  assert.equal(isInternalSystemError(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { syscall: "connect", errno: -111 })), true);
  assert.equal(isInternalSystemError(new Error("Only published materials can be assigned.")), false);
  assert.equal(isInternalSystemError(Object.assign(new Error("No"), { status: 403, code: "x" })), false);
});

test("CSV cells neutralise formulas but keep real numbers", () => {
  assert.equal(csvCell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvCell("@SUM(A1)"), `"'@SUM(A1)"`);
  assert.equal(csvCell(-4), `"-4"`);
  assert.equal(csvCell("Rahul"), `"Rahul"`);
});

test("live streams are capped per key and old slots age out", async () => {
  const key = `test:${Math.random()}`;
  const now = 1_000_000;
  const a = await acquireStreamSlot(key, 2, now);
  const b = await acquireStreamSlot(key, 2, now + 1);
  assert.ok(a && b);
  assert.equal(await acquireStreamSlot(key, 2, now + 2), null);
  await releaseStreamSlot(key, a);
  assert.ok(await acquireStreamSlot(key, 2, now + 3));
  // A slot whose stream died without releasing frees itself.
  assert.ok(await acquireStreamSlot(key, 2, now + STREAM_SLOT_MAX_AGE_MS + 10));
});
