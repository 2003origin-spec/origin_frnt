import test from "node:test";
import assert from "node:assert/strict";

import {
  examChoiceProfilePatch,
  examChoicesFor,
  modeForChoice,
  needsExamChoice,
  suggestedExamChoice,
} from "@/lib/exam-choice";

test("asks once, every student with no chosen mode", () => {
  assert.equal(needsExamChoice({ role: "student", studyModeExplicit: false, studyModePrompted: false }), true);
  assert.equal(needsExamChoice({ role: "student", studyModeExplicit: true, studyModePrompted: false }), false);
  assert.equal(needsExamChoice({ role: "student", studyModeExplicit: false, studyModePrompted: true }), false);
  assert.equal(needsExamChoice({ role: "teacher", studyModeExplicit: false, studyModePrompted: false }), false);
});

test("Foundation only for Class 9-10 or an unknown class", () => {
  assert.deepEqual(examChoicesFor("10"), ["foundation", "jee", "neet", "pcmb"]);
  assert.deepEqual(examChoicesFor(null), ["foundation", "jee", "neet", "pcmb"]);
  assert.deepEqual(examChoicesFor("11"), ["jee", "neet", "pcmb"]);
});

test("suggestion: course, then class, then subjects", () => {
  assert.equal(suggestedExamChoice({ selectedCourse: "NEET", studentClass: "12" }), "neet");
  assert.equal(suggestedExamChoice({ selectedCourse: "Foundation", studentClass: "12" }), null);
  assert.equal(suggestedExamChoice({ studentClass: "9" }), "foundation");
  assert.equal(suggestedExamChoice({ studentClass: "12", subjects: ["Physics", "Chemistry", "Mathematics"] }), "jee");
  assert.equal(suggestedExamChoice(null), null);
});

test("what is saved", () => {
  assert.equal(modeForChoice("foundation"), "pcmb");
  assert.deepEqual(examChoiceProfilePatch("neet"), { selectedCourse: "NEET", subjects: ["Physics", "Chemistry", "Biology"] });
  assert.deepEqual(examChoiceProfilePatch("foundation"), { selectedCourse: "Foundation", subjects: ["Physics", "Chemistry", "Mathematics", "Biology"] });
  assert.deepEqual(examChoiceProfilePatch("pcmb"), {});
});
