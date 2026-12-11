import assert from "node:assert/strict";
import test from "node:test";

import { decideDraftWrite } from "@/lib/contest/draft-buffer";

// N4 (security review 08/12/2026): a rev like 1e19 passed the check, then
// overflowed Postgres BIGINT in the drain and failed it for the whole contest.

test("a draft rev larger than a safe integer is rejected", () => {
  for (const rev of [1e19, Number.MAX_SAFE_INTEGER + 2, "1e300"]) {
    const decision = decideDraftWrite({ rev, answers: {} }, null);
    assert.equal(decision.ok, false, `rev ${rev} should be rejected`);
    if (!decision.ok) assert.equal(decision.code, 400);
  }
});

test("a normal draft rev is still accepted", () => {
  const decision = decideDraftWrite({ rev: 3, answers: {} }, 2);
  assert.equal(decision.ok, true);
  const big = decideDraftWrite({ rev: Number.MAX_SAFE_INTEGER, answers: {} }, null);
  assert.equal(big.ok, true);
});
