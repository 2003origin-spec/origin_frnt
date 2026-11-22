/**
 * "Which exam are you preparing for?" — the first-run question for a student
 * who never chose a study mode (22/11/2026; mirrors origin-app
 * src/features/exam-choice.ts).
 *
 * The old picker only appeared to students owning 2+ complete paid bundles, so
 * most students (668 on prod) were never asked. Now every student without a
 * mode is asked once. The answer is saved as the profile course (anyone may
 * set it) and as the study mode when they own that mode's subjects; otherwise
 * the prompt is just marked answered (they keep every subject on the website,
 * and the app reads the course).
 */

import { inferStudyModeFromProfile, type StudyMode } from "@/lib/study-mode";

export type ExamChoice = "foundation" | "jee" | "neet" | "pcmb";

export const EXAM_CHOICE_LABELS: Record<ExamChoice, string> = {
  foundation: "Foundation (Class 9–10)",
  jee: "JEE",
  neet: "NEET",
  pcmb: "PCMB",
};

export const EXAM_CHOICE_BLURB: Record<ExamChoice, string> = {
  foundation: "Physics · Chemistry · Maths · Biology",
  jee: "Physics · Chemistry · Maths",
  neet: "Physics · Chemistry · Biology",
  pcmb: "Physics · Chemistry · Maths · Biology",
};

const COURSE_VALUE: Record<Exclude<ExamChoice, "pcmb">, string> = { foundation: "Foundation", jee: "JEE", neet: "NEET" };
const COURSE_SUBJECTS: Record<Exclude<ExamChoice, "pcmb">, string[]> = {
  foundation: ["Physics", "Chemistry", "Mathematics", "Biology"],
  jee: ["Physics", "Chemistry", "Mathematics"],
  neet: ["Physics", "Chemistry", "Biology"],
};

function classOf(studentClass: string | null | undefined): string | null {
  const v = String(studentClass ?? "").trim().toLowerCase();
  return ["9", "10", "11", "12", "dropper"].includes(v) ? v : null;
}

/** Foundation is only for Class 9–10 (or a class we don't know yet). */
export function examChoicesFor(studentClass: string | null | undefined): ExamChoice[] {
  const c = classOf(studentClass);
  return c === null || c === "9" || c === "10" ? ["foundation", "jee", "neet", "pcmb"] : ["jee", "neet", "pcmb"];
}

export function modeForChoice(choice: ExamChoice): StudyMode {
  return choice === "foundation" ? "pcmb" : choice;
}

/** The option to pre-select, from what onboarding already knows. */
export function suggestedExamChoice(user: {
  studentClass?: string | null;
  selectedCourse?: string | null;
  subjects?: readonly string[] | null;
} | null | undefined): ExamChoice | null {
  const offered = examChoicesFor(user?.studentClass);
  const course = String(user?.selectedCourse ?? "").toLowerCase();
  const fromCourse: ExamChoice | null = /foundation/.test(course)
    ? "foundation"
    : /neet|aipmt|medical/.test(course)
      ? "neet"
      : /jee|engineering/.test(course)
        ? "jee"
        : null;
  if (fromCourse && offered.includes(fromCourse)) return fromCourse;
  const c = classOf(user?.studentClass);
  if (c === "9" || c === "10") return "foundation";
  const inferred = inferStudyModeFromProfile(null, user?.subjects ?? null);
  return inferred && offered.includes(inferred) ? inferred : null;
}

/** Ask once: a student with no chosen mode who was never asked. */
export function needsExamChoice(input: {
  role: string | null | undefined;
  studyModeExplicit: boolean;
  studyModePrompted: boolean;
}): boolean {
  return input.role === "student" && !input.studyModeExplicit && !input.studyModePrompted;
}

/** Profile fields the answer sets; PCMB keeps the course as it is. */
export function examChoiceProfilePatch(choice: ExamChoice): { selectedCourse?: string; subjects?: string[] } {
  if (choice === "pcmb") return {};
  return { selectedCourse: COURSE_VALUE[choice], subjects: COURSE_SUBJECTS[choice] };
}
