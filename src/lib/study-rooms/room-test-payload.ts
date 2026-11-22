/**
 * What the room host's "Configure Test" sends to /api/study-rooms/:id/configure-test.
 *
 * Mirrors the student Test Builder's "same for all" mode: when subjects are
 * picked, the question count is per subject and Biology is doubled under NEET
 * (the HOST's study mode — the room test is built under the host's scope, see
 * createCustomTestForRoom). The time is a per-question timer, like the builder.
 * Pure, so it runs in node:test.
 */

import {
  clampSecondsPerQuestion,
  resolveEqualCounts,
  totalQuestions,
  type SubjectCounts,
} from "@/lib/subject-test-plan";
import type { StudyMode } from "@/lib/study-mode";

export type RoomTestConfig = {
  subjects: string[];
  chapters: string[];
  classLevels: number[];
  exams: string[];
  /** Per subject when subjects are picked; the total for a mixed test. */
  question_count: number;
  secondsPerQuestion: number;
};

export type RoomTestConfigPayload = {
  subjects?: string[];
  chapters?: string[];
  class_levels?: number[];
  exams?: string[];
  difficulty: string;
  question_count: number;
  subject_question_counts?: Record<string, number>;
  seconds_per_question: number;
  /** ceil(questions × seconds / 60): a mixed test may be built by the analytics service, which only reads this. */
  duration_minutes: number;
};

/** Per-subject counts for the picked subjects ({} for a mixed test). */
export function roomSubjectCounts(config: RoomTestConfig, mode: StudyMode): SubjectCounts {
  return config.subjects.length ? resolveEqualCounts(config.subjects, config.question_count, mode) : {};
}

export function buildRoomTestPayload(config: RoomTestConfig, mode: StudyMode): RoomTestConfigPayload {
  const counts = roomSubjectCounts(config, mode);
  const perSubject = Object.keys(counts).length > 0;
  const questions = perSubject ? totalQuestions(counts) : config.question_count;
  const seconds = clampSecondsPerQuestion(config.secondsPerQuestion);
  return {
    // Empty arrays = "any / all / mixed" — mirror the Test Builder.
    subjects: config.subjects.length ? config.subjects : undefined,
    chapters: config.chapters.length ? config.chapters : undefined,
    class_levels: config.classLevels.length ? config.classLevels : undefined,
    exams: config.exams.length ? config.exams : undefined,
    // No user-facing difficulty filter (same as the builder) — every level.
    difficulty: "all",
    question_count: questions,
    ...(perSubject ? { subject_question_counts: counts as Record<string, number> } : {}),
    seconds_per_question: seconds,
    duration_minutes: Math.max(1, Math.ceil((questions * seconds) / 60)),
  };
}
