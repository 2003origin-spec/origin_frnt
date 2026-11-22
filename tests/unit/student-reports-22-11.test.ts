/**
 * Student reports of 22/11/2026: a right option marked wrong (choice questions
 * stored as "subjective"), an orange "NO" tag, and the room test missing the
 * builder's per-subject counts / NEET double Biology / timer.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { mapCatalogRow, type CatalogRow } from "@/server/ogcode-catalog";
import { gradeAnswer } from "@/legacy/assessments";
import { buildRoomTestPayload, type RoomTestConfig } from "@/lib/study-rooms/room-test-payload";

function row(overrides: Partial<CatalogRow>): CatalogRow {
  return {
    id: "q1", source_index: 1, text: "Where is most digested food absorbed?",
    options: ["Stomach", "Small intestine", "Large intestine", "Oesophagus"],
    correct_option: null, correct_options: null, answer_text: "Small intestine",
    answer_spec: null, tolerance: null, matrix_data: null, explanation: "", hint: null,
    subject: "biology", chapter: "Life Processes", concept: "Digestion", difficulty: "easy",
    image: null, option_images: null, tags: null, question_type: "subjective",
    acceptance_rate: 0, total_correct: 0, frequency: 0, is_challenge_of_day: false,
    contributor_workspace_id: null, attribution_name: null, attribution_logo_url: null,
    is_contributed: false, occurrence: null, class: 10, previous_year_question: null,
    ...overrides,
  };
}

const answer = (selectedOption: number) =>
  ({ questionId: "q1", selectedOption, selectedOptions: [], answerText: "", matrixPairs: [] }) as never;

test("a 'subjective' row whose answer is one of its options reads and grades as an MCQ", () => {
  const q = mapCatalogRow(row({}));
  assert.equal(q.questionType, "mcq");
  assert.equal(q.correctOption, 1);
  assert.equal(gradeAnswer(q, answer(1), "practice").isCorrect, true);
  assert.equal(gradeAnswer(q, answer(0), "practice").isCorrect, false);
});

test("the answer match ignores case, spacing and an 'A)' label", () => {
  const q = mapCatalogRow(row({ answer_text: "  b) small   INTESTINE " }));
  assert.equal(q.questionType, "mcq");
  assert.equal(q.correctOption, 1);
});

test("a real long-answer question stays subjective", () => {
  // No option equals the answer, or two do: the key can't be known.
  assert.equal(mapCatalogRow(row({ answer_text: "Absorption happens in the villi of the small intestine." })).questionType, "subjective");
  assert.equal(mapCatalogRow(row({ options: ["Small intestine", "Small intestine", "Liver"] })).questionType, "subjective");
  // Case twins: the exact-case option is the answer.
  assert.equal(mapCatalogRow(row({ options: ["small intestine", "Small intestine", "Liver"] })).correctOption, 1);
  assert.equal(mapCatalogRow(row({ options: null })).questionType, "subjective");
  assert.equal(mapCatalogRow(row({ options: ["Small intestine"] })).questionType, "subjective");
});

test("a stored key on one of two case twins stands (`$TtRr$` vs `$ttrr$`, `Na` vs `NA`)", () => {
  const dihybrid = row({ question_type: "mcq", options: ["$ttrr$", "$Ttrr$", "$TtRr$", "$TTRr$"], correct_option: 2, answer_text: "$TtRr$" });
  assert.equal(mapCatalogRow(dihybrid).correctOption, 2);
  const sodium = row({ question_type: "mcq", options: ["$\\ce{So}$", "$\\ce{Sd}$", "$\\ce{NA}$", "$\\ce{Na}$"], correct_option: 3, answer_text: "$\\ce{Na}$" });
  assert.equal(mapCatalogRow(sodium).correctOption, 3);
  // A wrong stored key still moves to the ONE option equal to the answer…
  assert.equal(mapCatalogRow(row({ question_type: "mcq", correct_option: 0 })).correctOption, 1);
  // …but an ambiguous match keeps the stored key.
  assert.equal(mapCatalogRow(row({ question_type: "mcq", correct_option: 2, options: ["Gut", "gut", "Liver"], answer_text: "GUT" })).correctOption, 2);
});

test("real MCQs, MSQs and numericals are untouched", () => {
  assert.equal(mapCatalogRow(row({ question_type: "mcq", correct_option: 1 })).correctOption, 1);
  assert.equal(mapCatalogRow(row({ question_type: "msq", correct_options: [1, 2] })).questionType, "msq");
  assert.equal(mapCatalogRow(row({ question_type: "numerical", options: null, answer_text: "25" })).questionType, "numerical");
});

test("only 'YES' marks a previous-year question", () => {
  assert.equal(mapCatalogRow(row({ previous_year_question: "NO" })).previousYearQuestion, null);
  assert.equal(mapCatalogRow(row({ previous_year_question: "" })).previousYearQuestion, null);
  assert.equal(mapCatalogRow(row({ previous_year_question: null })).previousYearQuestion, null);
  assert.equal(mapCatalogRow(row({ previous_year_question: " yes " })).previousYearQuestion, "YES");
});

const base: RoomTestConfig = {
  subjects: [], chapters: [], classLevels: [], exams: [], question_count: 10, secondsPerQuestion: 120,
};

test("room test: picked subjects send per-subject counts, NEET doubles Biology", () => {
  const p = buildRoomTestPayload({ ...base, subjects: ["physics", "chemistry", "biology"], question_count: 10 }, "neet");
  assert.deepEqual(p.subject_question_counts, { physics: 10, chemistry: 10, biology: 20 });
  assert.equal(p.question_count, 40);
  assert.equal(p.difficulty, "all");
  assert.equal(p.seconds_per_question, 120);
  assert.equal(p.duration_minutes, 80);
});

test("room test: JEE keeps 1:1:1, a mixed test sends one total, the timer is clamped", () => {
  const jee = buildRoomTestPayload({ ...base, subjects: ["physics", "mathematics"], question_count: 5 }, "jee");
  assert.deepEqual(jee.subject_question_counts, { physics: 5, mathematics: 5 });
  const mixed = buildRoomTestPayload({ ...base, question_count: 30, secondsPerQuestion: 5, classLevels: [9] }, "pcmb");
  assert.equal(mixed.subject_question_counts, undefined);
  assert.equal(mixed.question_count, 30);
  assert.equal(mixed.seconds_per_question, 30);
  assert.equal(mixed.duration_minutes, 15);
  assert.deepEqual(mixed.class_levels, [9]);
  assert.equal(mixed.subjects, undefined);
});
