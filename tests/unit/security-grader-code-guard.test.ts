import test from "node:test";
import assert from "node:assert/strict";

import { symbolicGuardReason, symbolicSpecFor } from "../../src/lib/assessments/symbolic-guard";
import { looksLikeCodeInjection } from "../../src/server/grader-client";
import { REVIEW_HOLD_REASONS } from "../../src/lib/assessments/review-hold";

// Security audit 03/12/2026, item 1: sympy's parser ends in Python eval(), so a
// typed "formula" such as sqrt.__globals__... ran code in the grader.
const EXPLOITS = [
  "sqrt.__globals__.get(1)",
  "x.__class__",
  "sin . real",
  "(x).conjugate()",
];

const SPEC = { gradingMode: "symbolic_expression", targetVariable: null, allowRhsOnly: false };

test("code-like formula answers are held, not compared", () => {
  for (const answer of EXPLOITS) {
    assert.equal(symbolicGuardReason(answer, SPEC), "unsupported_characters", answer);
  }
  assert.ok(REVIEW_HOLD_REASONS.has("unsupported_characters"));
});

test("ordinary maths and decimals still pass the guard", () => {
  for (const answer of ["2.5x", ".5*x", "5. + x", "x**2 + 3*x", "sqrt(2)/2", "v = u + a*t"]) {
    assert.equal(symbolicGuardReason(answer, SPEC), null, answer);
  }
});

test("grader client never forwards code-like text", () => {
  assert.equal(looksLikeCodeInjection("sqrt.__globals__", true), true);
  assert.equal(looksLikeCodeInjection("a__b", false), true);
  assert.equal(looksLikeCodeInjection("x.name", true), true);
  // Prose answers may say "i.e." or "5 N. Then": only formula questions get the dot rule.
  assert.equal(looksLikeCodeInjection("the force, i.e. tension", false), false);
  assert.equal(looksLikeCodeInjection("5 N. Then", false), false);
  assert.equal(looksLikeCodeInjection("2.5x", true), false);
  assert.equal(looksLikeCodeInjection(null, true), false);
});

test("formula keys are detected as symbolic questions", () => {
  assert.notEqual(symbolicSpecFor({ answerText: "x**2 + 1" }), null);
  assert.equal(symbolicSpecFor({ answerText: "Photosynthesis" }), null);
});
