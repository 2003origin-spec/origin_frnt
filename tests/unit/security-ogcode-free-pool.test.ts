/**
 * Security audit 03/12/2026 item 9: a free student could get the answer and
 * solution of ANY OGCode question (detail checked study mode only; submit and
 * reveal returned the answer for any id), and the "500 free" cap was per filter,
 * so the whole bank could be listed chapter by chapter.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  FREE_POOL_HASH_CUTOFF,
  isInOgcodeFreePool,
  ogcodeFreePoolSql,
  ogcodeQuestionOpenByScope,
} from "@/server/ogcode-access";
import type { StudentScope } from "@/server/study-scope";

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


test("detail, submit, reveal, challenges and the list all use the same rule", () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, "../..", file), "utf8");
  const legacy = read("src/legacy/assessments.ts");
  assert.ok((legacy.match(/await assertOgcodeQuestionOpen\(/g) ?? []).length >= 2, "detail + submit");
  const actions = read("src/server/actions/ogcode-actions.ts");
  assert.ok((actions.match(/userCanOpenOgcodeQuestion\(/g) ?? []).length >= 2, "challenge + reveal");
  assert.match(read("src/server/ogcode-catalog.ts"), /ogcodeFreePoolSql\(/);
});

test("the old unpaginated list caps only free students (code review 08/12/2026)", () => {
  // Premium students' question page builds its Next/Previous queue from this
  // list; capping it at 500 cut their queue short.
  const src = readFileSync(path.resolve(__dirname, "../../src/legacy/assessments.ts"), "utf8");
  const body = src.slice(src.indexOf("export async function listOgcodeQuestions("));
  const block = body.slice(0, body.indexOf("return scoped"));
  assert.match(block, /gate\.enforced && !gate\.anyPremium\s*\?\s*filtered\.filter\(\(question\) => isInOgcodeFreePool\(question\.id\)\)\.slice\(0, FREE_SAMPLE_POOL_SIZE\)\s*:\s*filtered;/);
});
