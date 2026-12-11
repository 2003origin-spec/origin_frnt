// Legacy assessments implementation kept intact while the public server module
// is split into smaller category barrels.
import {
  buildPointsSummary,
  buildTimeAnalytics,
  calculateTimedPracticeScore,
  getOrCreateDailyActivity,
  getOrCreateStreak,
  updateUserStreak,
  updateUserStudyTime,
  awardPoints,
  applyOgcodeScoreDelta,
} from "@/server/gamification";
import { assessmentAwardKey, claimPointAward } from "@/server/point-awards";
import {
  getOgcodeQuestionProgress,
  getOgcodeQuestionProgressMap,
  incrementOgcodeAttempt,
  listOgcodeFinishedQuestionIds,
  markOgcodeRevealed,
  recordOgcodeTerminal,
} from "@/server/ogcode-progress";
import { getOgcodeLikeInfo, getOgcodeLikeInfoMap } from "@/server/ogcode-likes";
import {
  getOgcodeOptionCounts,
  recordOgcodeOptionChoices,
  toDisplayedOptionDistribution,
} from "@/server/ogcode-option-stats";
import { completeOgcodeChallengesForAttempt } from "@/server/ogcode-challenges";
import { toAbsoluteMediaUrl } from "@/lib/media-url";
import { gradeNumericText } from "@/lib/assessments/numeric-tolerance";
import { isNoPenalty, isReviewHold } from "@/lib/assessments/review-hold";
import { symbolicGuardReason, symbolicSpecFor } from "@/lib/assessments/symbolic-guard";
import { parseStrictNumber } from "@/lib/assessments/parse-strict-number";
import { gradeMatrixPairs } from "@/lib/assessments/matrix-grade";
import { semanticBand as getSemanticBand, semanticCreditAwarded } from "@/lib/assessments/semantic-credit";
import { createNotification } from "@/server/notifications";
import {
  OGCODE_ATTEMPT_CAPS,
  computeOgcodeScore,
} from "@/server/ogcode-scoring";
import {
  getOgcodeCatalogCounts,
  getOgcodeCatalogQuestionById,
  getOgcodeCatalogQuestionMap,
  getOgcodeQuestionStatsMessage,
  incrementOgcodeCatalogQuestionStats,
  listOgcodeCatalogChapters,
  listOgcodeCatalogQuestionPage,
  listOgcodeCatalogQuestions,
} from "@/server/ogcode-catalog";
import { getDailyQuestionId } from "@/server/ogcode-daily-question";
import { istDateKey, istEpochDay } from "@/lib/ist-day";
import { eligibleClassBand } from "@/lib/qotd-eligibility";
import { subjectForDay } from "@/lib/qotd-rotation";
import { canOpenOgcodeQuestion, isInOgcodeFreePool, throwOgcodeQuestionLocked } from "@/server/ogcode-access";
import { policyOverridesFromPersistedTest } from "@/server/assessments/full-test-builder";
import { consumeAttemptStartQuietly, resolveAttemptTimeTaken } from "@/server/attempt-starts";
import { minutesToSeconds } from "@/server/attempt-timing";
import { getUserPostgresPool, isUserPostgresConfigured } from "@/server/user-postgres";
import {
  GraderContractError,
  gradeAssessmentBatchWithService,
  gradePracticeAnswerWithService,
  type AssessmentBatchGradeResult,
  type GraderScoringPolicy,
} from "@/server/grader-client";
import {
  DEFAULT_TEST_SCORING_POLICY,
  computeMarksFromCredit,
  scoringPolicyForQuestion,
  validateResolvedAssessmentQuestions,
  type AssessmentResolutionMetadata,
  type AssessmentSourceType,
} from "@/server/assessment-orchestrator";
import {
  generateCustomTestWithService,
  type AnalyticsContextPayload,
  type AnalyticsDppAttemptRequest,
  type AnalyticsDppAttemptResponse,
  type AnalyticsGradedAttempt,
  type AnalyticsTestAnalysisRequest,
  type AnalyticsTopicSignal,
} from "@/server/analytics-client";
import {
  getAttemptedQuestionIdsForUser,
  getDppPlanDetail,
  getAttemptSummaryBulk,
  getLatestDppAttemptForPlan,
  listLatestDppAttemptsForPlans,
  getPersistedCustomTest,
  getPersistedCustomTestById,
  getPersistedResultById,
  getRecentWeakTopicsForUser,
  getOgcodeProgressForUser,
  listDppQuestionResultsForPlans,
  listPendingDppPlans,
  listPersistedCustomTests,
  listPersistedTestResults,
  persistDppAttemptResult,
  persistGeneratedCustomTest,
  persistTestAnalysisResult,
  recordDppQuestionResult,
  recordDppQuestionResults,
  type PersistedCustomTestRecord,
  type DppQuestionResultRecord,
  type PersistedDppAttemptRecord,
  type PersistedDppPlanRecord,
  type PersistedTestResultRecord,
  type PersistDppAttemptInput,
  type PersistTestAnalysisInput,
} from "@/server/analytics-store";
import {
  drainOneAnalysisJobWithTimeout,
  enqueueAnalysisJob,
  kickAnalysisJobAfterResponse,
  settleAnalysisJobWithTimeout,
} from "@/server/analysis-jobs";
import type { PracticeQuestion, TestPreview } from "@/types";
import { metric } from "@/lib/metrics";
import type {
  AppStore,
  DifficultyLevel,
  StoredQuestion,
  StoredSubjectRank,
  StoredTest,
  StoredTestResult,
  StoredUser,
  StoredUserAnswer,
} from "@/server/store";
import { createId } from "@/server/store";
import { isOgcodePostgresConfigured, getOgcodePostgresPool } from "@/server/postgres";
import { clampLeaderboardLimit, getGlobalPointsLeaderboard } from "@/server/leaderboard-points";
import { buildTestClassificationFields } from "@/server/test-classification";
import { getStudentGate, type StudentGate } from "@/server/entitlements";
import {
  allowedSubjectsForPremiumSurface,
  assertTestSubjectsOpenable,
  clampSubjectsTo,
  clampSubjectsToScope,
  getStudentScope,
  narrowingSubjectsFilter,
  subjectVisibleUnderMode,
  subjectVisibleUnderScope,
  throwOutOfModeForbidden,
  throwPremiumRequired,
  type StudentScope,
} from "@/server/study-scope";
import { getExamBlueprint, isExamPresetId } from "@/lib/exam-blueprints";
import { ALL_SUBJECTS, FREE_SAMPLE_POOL_SIZE, normalizeSubject as canonicalSubject, type Subject } from "@/lib/entitlements";
import {
  clampSecondsPerQuestion,
  clampSubjectCounts,
  type SubjectCounts,
} from "@/lib/subject-test-plan";
import { isFeatureEnabled } from "@/lib/feature-flags";
import {
  getAssignedTestForStudent,
  getTeacherTestForRoom,
  getTestById as getTeacherTestById,
  listAssignedTestPreviewsForStudent,
  beginTeacherTestAttempt,
  markTeacherTestAttemptSubmitted,
  recordTeacherTestAttemptStart,
  type AssignedTestForStudent,
} from "@/server/workspaces/tests-store";
import {
  TEST_WINDOW_SUBMIT_GRACE_SECONDS,
  TestWindowError,
  canContinueTeacherTest,
  type TestWindowPhase,
} from "@/lib/assessments/test-window";
import { getContentQuestionStoredMap } from "@/server/workspaces/test-question-resolver";
import { getWorkspaceById } from "@/server/workspaces/store";
import {
  listStudentInstituteEnrollments,
  studentHasActiveEnrollment,
} from "@/server/workspaces/enrollments";
import {
  canStudentUseTeacherDpp,
  syncTeacherDppsForStudent,
} from "@/server/teacher-dpp-materializer";
import {
  buildTeacherDppScoringOverrides,
  safePercentage,
  teacherDppPlatformPoints,
  teacherTestPlatformPoints,
} from "@/server/teacher-dpp-scoring";
import { getTeacherDppScoringSnapshot } from "@/server/workspaces/teacher-dpp-store";
import {
  getOptionDisplayOrder,
  presentOptions,
  verifyOptionPresentationToken,
  type OptionPresentationScope,
} from "@/server/option-presentation";

export type QuestionAnswerPayload = {
  question_id?: string | number;
  questionId?: string | number;
  presentation_id?: string | null;
  presentationId?: string | null;
  selected_option?: number | null;
  selectedOption?: number | null;
  selected_options?: number[];
  selectedOptions?: number[];
  matrix_pairs?: number[][];
  matrixPairs?: number[][];
  answer_text?: string;
  answerText?: string;
  time_spent?: number;
  timeSpent?: number;
  is_marked_for_review?: boolean;
  isMarkedForReview?: boolean;
};

export type TestSubmissionPayload = {
  answers?: QuestionAnswerPayload[];
  time_taken?: number;
  timeTaken?: number;
  isMalpractice?: boolean;
  is_malpractice?: boolean;
};

export type PracticeSubmissionPayload = {
  presentation_id?: string | null;
  presentationId?: string | null;
  selected_option?: number | null;
  selectedOption?: number | null;
  selected_options?: number[];
  selectedOptions?: number[];
  matrix_pairs?: number[][];
  matrixPairs?: number[][];
  answer_text?: string;
  answerText?: string;
  time_spent?: number;
  timeSpent?: number;
};

export type CustomTestPayload = {
  /** Single subject (legacy). Prefer `subjects` for multi-select. */
  subject?: string;
  /** Multiple subjects (multi-select). Empty/omitted = all subjects (mixed). */
  subjects?: string[];
  difficulty?: string;
  /** Single chapter (legacy). Prefer `chapters` for multi-select. */
  chapter?: string;
  /** Multiple chapters (OGCode-style multi-select). Union-matched in the query. */
  chapters?: string[];
  /** 11 or 12 (legacy single). Prefer `class_levels`. */
  class_level?: number;
  /** Multiple classes (multi-select). Union-matched. */
  class_levels?: number[];
  /** Exam family: "JEE" | "NEET" | "AIPMT" (legacy single). Prefer `exams`. */
  exam?: string;
  /** Multiple exams (multi-select). Union-matched. */
  exams?: string[];
  question_count?: number;
  /**
   * Subject-wise question load: canonical subject → count (1..500). When present
   * this supersedes `question_count` and forces the local bank path (the
   * analytics service takes a single count capped at 50). Empty/omitted = use
   * `question_count`. Plan: V1/SUBJECTWISE_TEST_BUILDER_PLAN.md
   */
  subject_question_counts?: Record<string, number>;
  /**
   * Configurable per-question timer in seconds (clamped 30..300, default 120).
   * Total duration = ceil(totalQuestions × seconds_per_question / 60) unless
   * `duration_minutes` overrides.
   */
  seconds_per_question?: number;
  /** Optional override; omit to auto-compute. */
  duration_minutes?: number;
};

export type DppQuestionCheckPayload = PracticeSubmissionPayload & {
  question_id?: string | number;
  questionId?: string | number;
  /**
   * Practice re-attempt of a question that is already graded. The answer is
   * graded and explained exactly as normal but NOTHING is written: the first
   * answer is the one that counts, so a retry can never move the score.
   * Plan: V1/allmd/TEACHER_DPP_DELIVERY_AND_LIVE_SCORING_PLAN.md (D5)
   */
  retry?: boolean;
};

export type UpdateOgcodeLocationPayload = {
  subject?: string;
  latitude?: number | null;
  longitude?: number | null;
  share?: boolean;
};

export type OgcodeQuestionListFilters = {
  subject?: string | null;
  difficulty?: string | null;
  type?: string | null;
  search?: string | null;
  chapters?: string[] | null;
  // "fresh": not solved and not finished in practice (out of tries) — the deck.
  status?: OgcodeStatusFilter | null;
  limit?: number | null;
  offset?: number | null;
  classes?: number[] | null;
  occurrences?: string[] | null;
  subjects?: string[] | null;
  concepts?: string[] | null;
  pyqOnly?: boolean;
  /** §10 "Liked" filter axis — only questions the current user has liked. */
  likedOnly?: boolean;
  /** Institute-hallmark filter — only coaching-centre-contributed questions. */
  contributedOnly?: boolean;
};

export type OgcodeQuestionPage = {
  items: PracticeQuestion[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

export type OgcodeIndexData = {
  questionPage: OgcodeQuestionPage;
  userStats: Awaited<ReturnType<typeof getOgcodeUserStats>>;
  subjectRanks: Awaited<ReturnType<typeof getOgcodeSubjectRanks>>;
  chapters: string[] | null;
};

type TopicAccuracy = { topic: string; accuracy: number };

type GradeResult = {
  isCorrect: boolean;
  info: Record<string, unknown>;
  creditAwarded?: number;
  marksAwarded?: number;
  maxMarks?: number;
  needsReview?: boolean;
  evaluationSource?: string;
};

type SubjectiveMatch = {
  isCorrect: boolean;
  score: number;
  threshold: number;
  matchedTerms: string[];
  missingTerms: string[];
  matchMethod: "exact" | "formula" | "semantic";
};

type ReviewEntry = {
  questionId: string;
  concept: string;
  status: "correct" | "incorrect" | "unattempted";
  error: string;
  explanation: string;
  howToApproach: string;
};

/** Review entry for a question the student left unattempted (the Skip Log). */
function unattemptedReviewEntry(question: {
  id: string;
  concept: string;
  explanation: string;
  difficulty: string;
}): ReviewEntry {
  return {
    questionId: question.id,
    concept: question.concept,
    status: "unattempted",
    error: "Skipped / Not attempted",
    explanation: question.explanation,
    howToApproach: `You skipped this ${question.difficulty} ${question.concept} question — attempt it now and review the solution so it doesn't cost you next time.`,
  };
}

type QuestionPresentationContext = {
  scope: OptionPresentationScope;
  assessmentId: string;
  attemptKey: string | number;
};

type SerializeQuestionOptions =
  | boolean
  | {
      includeCorrectFields?: boolean;
      presentationContext?: QuestionPresentationContext;
    };

type PreparedAnswer = {
  answer: StoredUserAnswer;
  displayOrder: number[] | null;
};

type SerializedError = {
  name: string;
  message: string;
  code?: string;
  status?: number;
};

const ANALYTICS_DEGRADED_REASON = "Analytics service unavailable; showing locally scored fallback.";

function serializeError(err: unknown): SerializedError {
  if (err instanceof Error) {
    const maybeRecord = err as Error & { code?: unknown; status?: unknown };
    return {
      name: err.name,
      message: err.message,
      code: typeof maybeRecord.code === "string" ? maybeRecord.code : undefined,
      status: typeof maybeRecord.status === "number" ? maybeRecord.status : undefined,
    };
  }

  return {
    name: "NonError",
    message: typeof err === "string" ? err : "Unknown error",
  };
}

function analyticsFallbackReason(err: SerializedError): string {
  return err.code ?? (err.status ? String(err.status) : err.name || "unknown");
}

function recordAnalyticsFallback(input: {
  scope: "submitTest" | "createCustomTest" | "submitDpp" | "generateOgcodeSelection";
  userId: string;
  assessmentId: string | null;
  err: unknown;
}) {
  const requestId = createId("req");
  const serialized = serializeError(input.err);
  const reason = analyticsFallbackReason(serialized);
  const metricName =
    input.scope === "submitTest"
      ? "origin.submit.fallback"
      : input.scope === "submitDpp"
        ? "origin.dpp.fallback"
        : "origin.custom_test.fallback";

  console.error(`[assessments.${input.scope}] analytics fallback`, {
    userId: input.userId,
    assessmentId: input.assessmentId,
    requestId,
    err: serialized,
  });
  metric(metricName, { service: "analytics", reason });

  return { requestId, reason };
}

function withDegradedPayload<T extends Record<string, unknown>>(payload: T, reason = ANALYTICS_DEGRADED_REASON): T {
  return {
    ...payload,
    degraded: true,
    degradedReason: reason,
    degraded_reason: reason,
  };
}

function normalizeSubject(subject: string): string {
  return subject.toLowerCase();
}

/**
 * Phase 1.4 — whether a subject-tagged item is visible to a (possibly free)
 * student under their entitlement gate. `mixed`/unknown subjects show for any
 * premium; the four billable subjects require the matching entitlement. When
 * gating is not enforced (flag off / non-student) everything is visible.
 */
function subjectVisibleUnderGate(subjectRaw: string | null | undefined, gate: StudentGate): boolean {
  if (!gate.enforced) return true;
  if (!gate.anyPremium) return false;
  const raw = String(subjectRaw ?? "").trim().toLowerCase();
  if (!raw || raw === "mixed" || raw === "all") return true;
  const canonical = canonicalSubject(raw);
  if (!canonical) return true;
  return gate.subjects.includes(canonical);
}

/**
 * OG Code subject visibility. Distinct from the tests/DPP rule because free
 * students legitimately see the OG Code sample pool: premium students get
 * entitlements ∩ mode, everyone else gets mode only. Using
 * `subjectVisibleUnderScope` here would blank the whole free pool.
 */
function ogcodeSubjectVisible(subjectRaw: string | null | undefined, scope: StudentScope): boolean {
  return scope.gate.enforced && scope.gate.anyPremium
    ? subjectVisibleUnderScope(subjectRaw, scope)
    : subjectVisibleUnderMode(subjectRaw, scope);
}

/** Throw a 403 — used to refuse access to content outside a student's entitlement. */
function throwEntitlementForbidden(message: string): never {
  const err = new Error(message);
  (err as { status?: number }).status = 403;
  throw err;
}

function normalizeDifficulty(difficulty: string): DifficultyLevel {
  const normalized = String(difficulty ?? "").trim().toLowerCase();
  if (normalized === "easy" || normalized === "medium" || normalized === "hard" || normalized === "insane") {
    return normalized as DifficultyLevel;
  }
  return "medium";
}

function sortedNumbers(values: number[] | undefined | null): number[] {
  return [...(values ?? [])].sort((left, right) => left - right);
}

function isPresentedChoiceQuestion(question: StoredQuestion): boolean {
  return (
    (question.questionType === "mcq" || question.questionType === "msq") &&
    Array.isArray(question.options) &&
    question.options.length > 1
  );
}

function normalizeSerializeQuestionOptions(options: SerializeQuestionOptions): {
  includeCorrectFields: boolean;
  presentationContext?: QuestionPresentationContext;
} {
  if (typeof options === "boolean") {
    return { includeCorrectFields: options };
  }
  return {
    includeCorrectFields: options.includeCorrectFields ?? true,
    presentationContext: options.presentationContext,
  };
}

function remapPresentedAnswer(
  userId: string,
  question: StoredQuestion,
  answer: StoredUserAnswer,
  expectedPresentation?: Partial<Pick<QuestionPresentationContext, "scope" | "assessmentId">>,
): PreparedAnswer {
  if (!isPresentedChoiceQuestion(question)) {
    return { answer, displayOrder: null };
  }

  if (!answer.presentationId) {
    if (hasResponse(answer)) {
      throw new Error("Option presentation token is required.");
    }
    return { answer, displayOrder: null };
  }

  const payload = verifyOptionPresentationToken(answer.presentationId, {
    userId,
    questionId: question.id,
    optionCount: question.options?.length ?? 0,
    scope: expectedPresentation?.scope,
    assessmentId: expectedPresentation?.assessmentId,
  });

  if (!payload) {
    throw new Error("Invalid option presentation token.");
  }

  const displayOrder = getOptionDisplayOrder(payload);
  const selectedOption =
    answer.selectedOption === null
      ? null
      : displayOrder[answer.selectedOption] ?? -1;
  const selectedOptions =
    answer.selectedOptions?.map((optionIndex) => displayOrder[optionIndex] ?? -1) ?? null;

  return {
    answer: {
      ...answer,
      selectedOption,
      selectedOptions,
    },
    displayOrder,
  };
}

function toPresentedGradeInfo(
  question: StoredQuestion,
  info: Record<string, unknown>,
  displayOrder: number[] | null,
): Record<string, unknown> {
  if (!displayOrder) {
    return info;
  }

  if (question.questionType === "mcq" && question.correctOption !== null) {
    const displayedCorrectOption = displayOrder.indexOf(question.correctOption);
    return {
      ...info,
      correctOption: displayedCorrectOption >= 0 ? displayedCorrectOption : null,
      correct_option: displayedCorrectOption >= 0 ? displayedCorrectOption : null,
    };
  }

  if (question.questionType === "msq" && question.correctOptions?.length) {
    const displayedCorrectOptions = question.correctOptions
      .map((correctOption) => displayOrder.indexOf(correctOption))
      .filter((optionIndex) => optionIndex >= 0)
      .sort((left, right) => left - right);
    return {
      ...info,
      correctOptions: displayedCorrectOptions,
      correct_options: displayedCorrectOptions,
    };
  }

  return info;
}

const SUPERSCRIPT_MAP = new Map<string, string>([
  ["\u2070", "0"],
  ["\u00b9", "1"],
  ["\u00b2", "2"],
  ["\u00b3", "3"],
  ["\u2074", "4"],
  ["\u2075", "5"],
  ["\u2076", "6"],
  ["\u2077", "7"],
  ["\u2078", "8"],
  ["\u2079", "9"],
  ["\u207b", "-"],
  ["\u207a", "+"],
]);

const GREEK_SYMBOL_MAP = new Map<string, string>([
  ["\u0391", "alpha"],
  ["\u03b1", "alpha"],
  ["\u0392", "beta"],
  ["\u03b2", "beta"],
  ["\u0393", "gamma"],
  ["\u03b3", "gamma"],
  ["\u0394", "delta"],
  ["\u03b4", "delta"],
  ["\u0395", "epsilon"],
  ["\u03b5", "epsilon"],
  ["\u0396", "zeta"],
  ["\u03b6", "zeta"],
  ["\u0397", "eta"],
  ["\u03b7", "eta"],
  ["\u0398", "theta"],
  ["\u03b8", "theta"],
  ["\u039b", "lambda"],
  ["\u03bb", "lambda"],
  ["\u039c", "mu"],
  ["\u03bc", "mu"],
  ["\u03a0", "pi"],
  ["\u03c0", "pi"],
  ["\u03a1", "rho"],
  ["\u03c1", "rho"],
  ["\u03a3", "sigma"],
  ["\u03c3", "sigma"],
  ["\u03c2", "sigma"],
  ["\u03a4", "tau"],
  ["\u03c4", "tau"],
  ["\u03a6", "phi"],
  ["\u03c6", "phi"],
  ["\u03a9", "omega"],
  ["\u03c9", "omega"],
]);

const WORD_NUMBER_MAP = new Map<string, string>([
  ["zero", "0"],
  ["one", "1"],
  ["two", "2"],
  ["three", "3"],
  ["four", "4"],
  ["five", "5"],
  ["six", "6"],
  ["seven", "7"],
  ["eight", "8"],
  ["nine", "9"],
  ["ten", "10"],
]);

const STOPWORDS = new Set([
  "a",
  "all",
  "an",
  "and",
  "approximately",
  "approx",
  "are",
  "as",
  "at",
  "be",
  "by",
  "concept",
  "dependent",
  "does",
  "equals",
  "explained",
  "for",
  "from",
  "has",
  "have",
  "hence",
  "if",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "same",
  "that",
  "the",
  "their",
  "they",
  "then",
  "therefore",
  "this",
  "to",
  "value",
  "which",
  "will",
  "with",
]);

const TOKEN_ALIASES = new Map<string, string>([
  ["acts", "act"],
  ["acting", "act"],
  ["behaves", "behave"],
  ["behaving", "behave"],
  ["degrees", "degree"],
  ["sec", "second"],
  ["seconds", "second"],
  ["approximate", "approx"],
  ["approximation", "approx"],
  ["speed", "velocity"],
  ["velocities", "velocity"],
  ["accelerations", "acceleration"],
  ["opencircuit", "open_circuit"],
  ["shortcircuit", "short_circuit"],
  ["taninverse", "arctan"],
  ["arctangent", "arctan"],
  ["sininverse", "arcsin"],
  ["arcsine", "arcsin"],
  ["cosinverse", "arccos"],
  ["arccosine", "arccos"],
]);

const FORMULA_SIGNAL_TOKENS = new Set([
  "sin",
  "cos",
  "tan",
  "arcsin",
  "arccos",
  "arctan",
  "sqrt",
  "log",
  "ln",
  "pi",
  "infinity",
]);

function replaceMappedSymbols(value: string, replacements: Map<string, string>): string {
  return Array.from(value, (character) => replacements.get(character) ?? character).join("");
}

function replaceSuperscripts(value: string): string {
  return replaceMappedSymbols(value, SUPERSCRIPT_MAP);
}

function replaceGreekLetters(value: string): string {
  return replaceMappedSymbols(value, GREEK_SYMBOL_MAP);
}

function normalizeEquationText(value: string | null | undefined): string {
  let normalized = replaceGreekLetters(replaceSuperscripts(String(value ?? "").normalize("NFKC")));
  normalized = normalized.replace(/[\u2212\u2013\u2014]/g, "-");

  for (const [word, numeric] of WORD_NUMBER_MAP.entries()) {
    normalized = normalized.replace(new RegExp(`\\b${word}\\b`, "gi"), ` ${numeric} `);
  }

  normalized = normalized
    .replace(/\\frac\s*{([^{}]+)}\s*{([^{}]+)}/g, " $1 / $2 ")
    .replace(/\\sqrt\s*{([^{}]+)}/g, " sqrt $1 ")
    .replace(/√\s*\(([^()]*)\)/g, " sqrt $1 ")
    .replace(/√\s*{([^{}]+)}/g, " sqrt $1 ")
    .replace(/√\s*([a-zA-Z0-9.]+)/g, " sqrt $1 ")
    .replace(/\\(?:times|cdot)/g, " x ")
    .replace(/\\(?:infty|infinity)/g, " infinity ")
    .replace(/\\tan\s*\^\s*\{\s*-?1\s*\}/g, " arctan ")
    .replace(/\\sin\s*\^\s*\{\s*-?1\s*\}/g, " arcsin ")
    .replace(/\\cos\s*\^\s*\{\s*-?1\s*\}/g, " arccos ")
    .replace(/\btan\s*\^\s*-?1\b/gi, " arctan ")
    .replace(/\bsin\s*\^\s*-?1\b/gi, " arcsin ")
    .replace(/\bcos\s*\^\s*-?1\b/gi, " arccos ")
    .replace(/\btan\s*-\s*1\b/gi, " arctan ")
    .replace(/\bsin\s*-\s*1\b/gi, " arcsin ")
    .replace(/\bcos\s*-\s*1\b/gi, " arccos ")
    .replace(/\bshort[\s-]*circuit\b/gi, " short_circuit ")
    .replace(/\bopen[\s-]*circuit\b/gi, " open_circuit ")
    .replace(/∞/g, " infinity ")
    .replace(/π/gi, " pi ")
    .replace(/[μµ]/g, " micro ")
    .replace(/[Ωω]/g, " ohm ")
    .replace(/°/g, " degree ")
    .replace(/×/g, " x ")
    .replace(/·/g, " ")
    .replace(/\b(\d+(?:\.\d+)?)\s*sec\b/gi, "$1 second ")
    .replace(/\b(\d+(?:\.\d+)?)\s*s\b/gi, "$1 second ")
    .replace(/\b(\d+(?:\.\d+)?)\s*cm\b/gi, "$1 centimeter ")
    .replace(/\b(\d+(?:\.\d+)?)\s*mm\b/gi, "$1 millimeter ")
    .replace(/\b(\d+(?:\.\d+)?)\s*kg\b/gi, "$1 kilogram ")
    .replace(/\b(\d+(?:\.\d+)?)\s*m\/s\b/gi, "$1 meter_per_second ")
    .replace(/\b(\d+(?:\.\d+)?)\s*m\/s\^?2\b/gi, "$1 meter_per_second_square ")
    .replace(/\b(\d+(?:\.\d+)?)\s*eV\b/g, "$1 electronvolt ")
    .replace(/[{}[\]()]/g, " ")
    .replace(/_/g, "")
    .replace(/([=:+\-*/^,;])/g, " $1 ")
    .replace(/[^\p{L}\p{N}_.%/+^=\-\s]/gu, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

  return normalized;
}

function normalizeFreeText(value: string | null | undefined): string {
  return normalizeEquationText(value);
}

function compactSemanticText(value: string | null | undefined): string {
  return normalizeFreeText(value).replace(/\s+/g, "");
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

// Free-text matcher helper only (compareNumericSignals): graded numerical /
// range answers go through parseStrictNumber (G2), never "first number wins".
function extractNumericValues(value: string | null | undefined): number[] {
  const matches = normalizeFreeText(value)
    .replace(/,/g, "")
    .match(/[-+]?\d*\.?\d+(?:e[-+]?\d+)?/gi);

  return (matches ?? [])
    .map((entry) => Number(entry))
    .filter((entry) => Number.isFinite(entry));
}

// Range answers are encoded "from|to" (see OGCodeWorkspace.tsx). Pipe-delimited
// because a comma inside a bound is a thousands separator / ambiguity for the
// strict parser, not a delimiter. Each side must be exactly one strict number.
function parseRangeAnswer(value: string | null | undefined): { from: number; to: number } | null {
  const parts = (value ?? "").split("|");
  if (parts.length !== 2) {
    return null;
  }
  const from = parseStrictNumber(parts[0]);
  const to = parseStrictNumber(parts[1]);
  if (from === null || to === null) {
    return null;
  }
  return { from, to };
}

function stemToken(token: string): string {
  if (token.endsWith("ies") && token.length > 4) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ing") && token.length > 5) {
    return token.slice(0, -3);
  }
  if (token.endsWith("ed") && token.length > 4) {
    return token.slice(0, -2);
  }
  if (token.endsWith("es") && token.length > 4 && !token.endsWith("ses")) {
    return token.slice(0, -2);
  }
  if (token.endsWith("s") && token.length > 3 && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

function canonicalizeToken(token: string): string | null {
  if (!token) {
    return null;
  }

  if (/^[-+]?\d*\.?\d+(?:e[-+]?\d+)?$/.test(token)) {
    const numeric = Number(token);
    return Number.isFinite(numeric) ? String(numeric) : token;
  }

  const squashed = token.replace(/_/g, "");
  const aliased = TOKEN_ALIASES.get(squashed) ?? token;
  const stemmed = stemToken(aliased);
  if (STOPWORDS.has(stemmed)) {
    return null;
  }
  if (stemmed.length <= 1 && !/^\d+$/.test(stemmed)) {
    return null;
  }
  return stemmed;
}

function extractSemanticTokens(value: string | null | undefined): string[] {
  return normalizeFreeText(value)
    .split(" ")
    .map((token) => token.replace(/[^a-z0-9_.]/g, ""))
    .map(canonicalizeToken)
    .filter((token): token is string => Boolean(token));
}

function normalizeFormulaComponent(token: string): string | null {
  if (!token) {
    return null;
  }
  if (/^[=+\-*/^]$/.test(token)) {
    return token;
  }

  if (/^[-+]?\d*\.?\d+(?:e[-+]?\d+)?$/.test(token)) {
    const numeric = Number(token);
    return Number.isFinite(numeric) ? String(numeric) : token;
  }

  const squashed = token.replace(/_/g, "");
  const aliased = TOKEN_ALIASES.get(squashed) ?? token;
  return aliased || null;
}

function extractFormulaComponents(value: string | null | undefined): string[] {
  return normalizeFreeText(value)
    .split(" ")
    .map((token) => token.trim())
    .filter(Boolean)
    .map(normalizeFormulaComponent)
    .filter((token): token is string => Boolean(token));
}

function formulaComponentWeight(token: string): number {
  if (/^[=+\-*/^]$/.test(token)) {
    return 1.2;
  }
  if (/^[-+]?\d/.test(token)) {
    return 1.1;
  }
  if (FORMULA_SIGNAL_TOKENS.has(token)) {
    return 1.4;
  }
  if (token.length === 1) {
    return 1;
  }
  return 1.15;
}

function isOperatorToken(token: string): boolean {
  return /^[=+\-*/^]$/.test(token);
}

function isMalformedFormulaComponents(tokens: string[]): boolean {
  if (!tokens.length) {
    return true;
  }

  if (isOperatorToken(tokens[0]) || isOperatorToken(tokens[tokens.length - 1])) {
    return true;
  }

  for (let index = 1; index < tokens.length; index += 1) {
    if (isOperatorToken(tokens[index - 1]) && isOperatorToken(tokens[index])) {
      return true;
    }
  }

  return false;
}

function weightedMultisetCoverage(expectedTokens: string[], submittedTokens: string[]) {
  const submittedCounts = new Map<string, number>();
  submittedTokens.forEach((token) => {
    submittedCounts.set(token, (submittedCounts.get(token) ?? 0) + 1);
  });

  let totalWeight = 0;
  let matchedWeight = 0;
  const matchedTerms: string[] = [];
  const missingTerms: string[] = [];

  expectedTokens.forEach((token) => {
    const weight = formulaComponentWeight(token);
    totalWeight += weight;
    const count = submittedCounts.get(token) ?? 0;
    if (count > 0) {
      matchedWeight += weight;
      matchedTerms.push(token);
      submittedCounts.set(token, count - 1);
    } else {
      missingTerms.push(token);
    }
  });

  return {
    score: totalWeight > 0 ? matchedWeight / totalWeight : 0,
    matchedTerms,
    missingTerms,
  };
}

function semanticTokenWeight(token: string): number {
  if (/^[-+]?\d/.test(token)) {
    return 2.5;
  }
  if (token.includes("_")) {
    return 1.8;
  }
  if (token.length >= 8) {
    return 1.5;
  }
  if (token.length >= 5) {
    return 1.2;
  }
  return 1;
}

function isCriticalSemanticToken(token: string): boolean {
  if (FORMULA_SIGNAL_TOKENS.has(token)) {
    return true;
  }
  return !/^\d/.test(token) && token.length >= 5;
}

function weightedCoverage(expectedTokens: string[], submittedTokens: string[]) {
  const submittedSet = new Set(submittedTokens);
  const uniqueExpected = [...new Set(expectedTokens)];
  let totalWeight = 0;
  let matchedWeight = 0;
  const matchedTerms: string[] = [];
  const missingTerms: string[] = [];

  uniqueExpected.forEach((token) => {
    const weight = semanticTokenWeight(token);
    totalWeight += weight;
    if (submittedSet.has(token)) {
      matchedWeight += weight;
      matchedTerms.push(token);
    } else {
      missingTerms.push(token);
    }
  });

  return {
    score: totalWeight > 0 ? matchedWeight / totalWeight : 0,
    matchedTerms,
    missingTerms,
  };
}

function buildCharNgrams(value: string, size = 3): Set<string> {
  const compact = compactSemanticText(value);
  if (!compact) {
    return new Set();
  }
  if (compact.length <= size) {
    return new Set([compact]);
  }

  const grams = new Set<string>();
  for (let index = 0; index <= compact.length - size; index += 1) {
    grams.add(compact.slice(index, index + size));
  }
  return grams;
}

function diceSimilarity(left: string, right: string): number {
  const leftGrams = buildCharNgrams(left);
  const rightGrams = buildCharNgrams(right);
  if (!leftGrams.size || !rightGrams.size) {
    return leftGrams.size === rightGrams.size ? 1 : 0;
  }

  let overlap = 0;
  leftGrams.forEach((gram) => {
    if (rightGrams.has(gram)) {
      overlap += 1;
    }
  });

  return (2 * overlap) / (leftGrams.size + rightGrams.size);
}

type NumericComparison = {
  score: number | null;
  conflicting: boolean;
};

function compareNumericSignals(expectedValue: string | null | undefined, submittedValue: string | null | undefined): NumericComparison {
  const expectedNumbers = extractNumericValues(expectedValue);
  if (!expectedNumbers.length) {
    return { score: null, conflicting: false };
  }

  const submittedNumbers = extractNumericValues(submittedValue);
  if (!submittedNumbers.length) {
    return { score: 0, conflicting: false };
  }

  const usedIndices = new Set<number>();
  let matched = 0;

  expectedNumbers.forEach((expected) => {
    const tolerance = Math.max(Math.abs(expected) * 0.02, 0.01);
    const matchIndex = submittedNumbers.findIndex(
      (submitted, index) => !usedIndices.has(index) && Math.abs(submitted - expected) <= tolerance,
    );
    if (matchIndex >= 0) {
      matched += 1;
      usedIndices.add(matchIndex);
    }
  });

  return {
    score: matched / expectedNumbers.length,
    conflicting: matched === 0 && submittedNumbers.length > 0,
  };
}

function buildSemanticVariants(expectedValue: string | null | undefined): string[] {
  const raw = String(expectedValue ?? "").trim();
  if (!raw) {
    return [];
  }
  const formulaHeavy = isFormulaHeavy(raw);

  const variants = new Map<string, { source: "raw" | "context" | "alternative" | "equals"; density: number }>();
  const addVariant = (candidate: string, source: "raw" | "context" | "alternative" | "equals") => {
    const trimmed = candidate.replace(/\s+/g, " ").trim();
    if (!trimmed) {
      return;
    }
    const density = extractSemanticTokens(trimmed).length + extractNumericValues(trimmed).length;
    variants.set(trimmed, { source, density });
  };

  addVariant(raw, "raw");
  if (!formulaHeavy) {
    const withoutParenthetical = raw.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
    if (withoutParenthetical && withoutParenthetical !== raw) {
      addVariant(withoutParenthetical, "context");
    }

    [...raw.matchAll(/\(([^)]*)\)/g)].forEach((match) => {
      addVariant(match[1], "context");
      if (match[1].includes(":")) {
        addVariant(match[1].split(":").slice(1).join(":").trim(), "context");
      }
    });

    if (raw.includes(":")) {
      addVariant(raw.split(":").slice(1).join(":").trim(), "context");
    }
  }

  const pending = [...variants.keys()];
  pending.forEach((candidate) => {
    if (candidate.includes("=")) {
      addVariant(candidate.split("=").slice(1).join("=").trim(), "equals");
    }
    if (/\bor\b/i.test(candidate)) {
      candidate
        .split(/\bor\b/i)
        .map((part) => part.trim())
        .filter(Boolean)
        .forEach((part) => addVariant(part, "alternative"));
    }
  });

  const rawDensity = variants.get(raw)?.density ?? 0;
  return [...variants.entries()]
    .filter(([, meta]) => {
      if (meta.source === "raw" || meta.source === "alternative" || meta.source === "equals") {
        return true;
      }
      return meta.density >= Math.max(2, Math.ceil(rawDensity * 0.5));
    })
    .map(([candidate]) => candidate);
}

function contextCoverage(question: StoredQuestion, submittedTokens: string[]): number {
  const contextReference = `${question.concept ?? ""} ${String(question.explanation ?? "").split(/[.?!]/)[0] ?? ""}`;
  const contextTokens = extractSemanticTokens(contextReference).slice(0, 8);
  if (!contextTokens.length) {
    return 0;
  }
  return weightedCoverage(contextTokens, submittedTokens).score;
}

function isFormulaHeavy(value: string): boolean {
  return /[=\\/^*+\-]|arctan|arcsin|arccos|sqrt|pi|infinity|short_circuit|open_circuit/.test(
    normalizeFreeText(value),
  );
}

function evaluateSubjectiveVariant(
  question: StoredQuestion,
  expectedVariant: string,
  submittedValue: string | null | undefined,
): SubjectiveMatch {
  if (!compactSemanticText(submittedValue)) {
    return {
      isCorrect: false,
      score: 0,
      threshold: 1,
      matchedTerms: [],
      missingTerms: extractSemanticTokens(expectedVariant),
      matchMethod: "semantic",
    };
  }

  const submittedTokens = extractSemanticTokens(submittedValue);
  const expectedTokens = extractSemanticTokens(expectedVariant);
  const coverage = weightedCoverage(expectedTokens, submittedTokens);
  const criticalExpectedTokens = expectedTokens.filter(isCriticalSemanticToken);
  const criticalCoverage = weightedCoverage(criticalExpectedTokens, submittedTokens);
  const nonNumericCriticalCoverage = weightedCoverage(
    criticalExpectedTokens.filter((token) => !/^\d/.test(token)),
    submittedTokens,
  );
  const numericComparison = compareNumericSignals(expectedVariant, submittedValue);
  const formulaScore = diceSimilarity(expectedVariant, submittedValue ?? "");
  const contextScore = contextCoverage(question, submittedTokens);
  const formulaHeavy = isFormulaHeavy(expectedVariant);
  const submittedFormulaComponents = formulaHeavy ? extractFormulaComponents(submittedValue) : [];
  const formulaStructure = formulaHeavy
    ? weightedMultisetCoverage(
        extractFormulaComponents(expectedVariant),
        submittedFormulaComponents,
      )
    : null;
  const malformedFormula = formulaHeavy && isMalformedFormulaComponents(submittedFormulaComponents);

  const components: Array<[number, number]> = formulaHeavy
    ? [
        [coverage.score, 0.25],
        [formulaScore, 0.25],
      ]
    : [
        [coverage.score, 0.58],
        [formulaScore, 0.22],
      ];

  if (formulaStructure) {
    components.push([formulaStructure.score, 0.3]);
  }

  if (numericComparison.score !== null) {
    components.push([numericComparison.score, formulaHeavy ? 0.14 : 0.14]);
  }
  if (contextScore > 0) {
    components.push([Math.min(contextScore, 0.8), formulaHeavy ? 0.06 : 0.06]);
  }

  const totalWeight = components.reduce((sum, [, weight]) => sum + weight, 0);
  let score =
    totalWeight > 0
      ? components.reduce((sum, [value, weight]) => sum + value * weight, 0) / totalWeight
      : 0;

  const semanticDensity = Math.max(expectedTokens.length, extractNumericValues(expectedVariant).length);
  let threshold = formulaHeavy ? 0.68 : 0.72;
  if (semanticDensity >= 5) {
    threshold -= 0.06;
  } else if (semanticDensity <= 2) {
    threshold += 0.08;
  }

  const exactCompactMatch = compactSemanticText(expectedVariant) === compactSemanticText(submittedValue);
  if (exactCompactMatch) {
    return {
      isCorrect: true,
      score: 1,
      threshold,
      matchedTerms: coverage.matchedTerms,
      missingTerms: coverage.missingTerms,
      matchMethod: "exact",
    };
  }

  if (coverage.score >= 0.95 || formulaScore >= 0.94) {
    score = Math.max(score, threshold);
  }

  if (
    !formulaHeavy &&
    nonNumericCriticalCoverage.score === 1 &&
    nonNumericCriticalCoverage.matchedTerms.length > 0 &&
    (numericComparison.score === 1 || formulaScore >= 0.55)
  ) {
    score = Math.max(score, threshold);
  }

  if (
    numericComparison.score === 1 &&
    (formulaScore >= 0.55 || coverage.score >= 0.6) &&
    (!formulaHeavy || criticalCoverage.score >= 0.8)
  ) {
    score = Math.max(score, threshold);
  }

  if (numericComparison.conflicting && coverage.score < 0.85 && formulaScore < 0.85) {
    score = Math.min(score, threshold - 0.15);
  }

  if (formulaHeavy && criticalCoverage.score < 0.55) {
    score = Math.min(score, threshold - (criticalCoverage.score < 0.25 ? 0.18 : 0.08));
  }

  if (formulaHeavy && formulaStructure && formulaStructure.score < 0.88) {
    score = Math.min(score, threshold - (formulaStructure.score < 0.72 ? 0.2 : 0.1));
  }

  if (malformedFormula) {
    score = Math.min(score, threshold - 0.28);
  }

  score = clamp01(score);
  threshold = clamp01(threshold);

  const matchMethod: SubjectiveMatch["matchMethod"] =
    formulaScore >= coverage.score + 0.12 ? "formula" : "semantic";

  return {
    isCorrect: score >= threshold,
    score,
    threshold,
    matchedTerms: coverage.matchedTerms,
    missingTerms: coverage.missingTerms,
    matchMethod,
  };
}

function answersMatchAsText(question: StoredQuestion, submittedValue: string | null | undefined): SubjectiveMatch {
  if (!String(submittedValue ?? "").trim()) {
    return {
      isCorrect: false,
      score: 0,
      threshold: 1,
      matchedTerms: [],
      missingTerms: [],
      matchMethod: "semantic",
    };
  }

  const variants = buildSemanticVariants(question.answerText);
  if (!variants.length) {
    return {
      isCorrect: false,
      score: 0,
      threshold: 1,
      matchedTerms: [],
      missingTerms: [],
      matchMethod: "semantic",
    };
  }

  return variants.reduce<SubjectiveMatch>((best, variant) => {
    const current = evaluateSubjectiveVariant(question, variant, submittedValue);
    if (current.score > best.score) {
      return current;
    }
    return best;
  }, {
    isCorrect: false,
    score: 0,
    threshold: 1,
    matchedTerms: [],
    missingTerms: [],
    matchMethod: "semantic",
  });
}

function normalizeAnswer(payload: QuestionAnswerPayload | PracticeSubmissionPayload): StoredUserAnswer {
  return {
    questionId: String(
      (payload as QuestionAnswerPayload).questionId ??
        (payload as QuestionAnswerPayload).question_id ??
        "",
    ),
    presentationId:
      payload.presentationId ??
      payload.presentation_id ??
      null,
    selectedOption:
      payload.selectedOption ??
      payload.selected_option ??
      null,
    selectedOptions:
      payload.selectedOptions ??
      payload.selected_options ??
      null,
    matrixPairs:
      payload.matrixPairs ??
      payload.matrix_pairs ??
      null,
    answerText:
      (payload.answerText ?? payload.answer_text ?? null)
        ?.trim().replace(/\s+/g, ' ') ?? null,
    timeSpent:
      payload.timeSpent ??
      payload.time_spent ??
      0,
    isMarkedForReview:
      (payload as QuestionAnswerPayload).isMarkedForReview ??
      (payload as QuestionAnswerPayload).is_marked_for_review ??
      false,
  };
}

function hasResponse(answer: StoredUserAnswer): boolean {
  return (
    answer.selectedOption !== null ||
    Boolean(answer.selectedOptions?.length) ||
    Boolean(answer.matrixPairs?.length) ||
    Boolean(answer.answerText?.trim())
  );
}

/**
 * How many units full credit is made of, for policies that award marks per unit
 * rather than as a fraction (JEE Advanced multiple-correct: +1 per correct
 * option chosen; matrix-match: +N per fully-correct row). Every other type is
 * all-or-nothing, so 0 tells `computeMarksFromCredit` to stay on the fractional path.
 */
function partialUnitsForQuestion(question: StoredQuestion): number {
  if (question.questionType === "msq") {
    return question.correctOptions?.length ?? 0;
  }
  if (question.questionType === "matrix_match") {
    return new Set((question.matrixData?.correct_pairs ?? []).map((pair) => pair[0])).size;
  }
  return 0;
}

function withLocalScoring(
  question: StoredQuestion,
  answer: StoredUserAnswer,
  grade: Pick<GradeResult, "isCorrect" | "info"> & { creditAwarded?: number },
  sourceType: AssessmentSourceType = "test",
): GradeResult {
  const policy = scoringPolicyForQuestion(question, sourceType);
  const creditAwarded = grade.creditAwarded ?? (grade.isCorrect ? 1 : 0);
  const needsReview = Boolean(grade.info.needsReview ?? grade.info.needs_review);
  const marksAwarded = computeMarksFromCredit({
    answered: hasResponse(answer),
    isCorrect: grade.isCorrect,
    creditAwarded,
    policy,
    partialUnits: partialUnitsForQuestion(question),
    reviewHold: isReviewHold(grade),
    noPenalty: isNoPenalty(grade),
  });
  return {
    ...grade,
    creditAwarded,
    marksAwarded,
    maxMarks: policy.correctMarks,
    needsReview,
    evaluationSource: "local_fallback",
    info: {
      ...grade.info,
      creditAwarded,
      credit_awarded: creditAwarded,
      marksAwarded,
      marks_awarded: marksAwarded,
      maxMarks: policy.correctMarks,
      max_marks: policy.correctMarks,
      evaluationSource: "local_fallback",
      evaluation_source: "local_fallback",
    },
  };
}

/**
 * Local-fallback grader (used when grader-service is down / circuit-open).
 * Exported for tests/unit/grading-parity.test.ts, which pins it to the Python
 * engine through tests/fixtures/grading-parity.json.
 */
export function gradeAnswer(question: StoredQuestion, answer: StoredUserAnswer, sourceType: AssessmentSourceType = "test"): GradeResult {
  if (question.questionType === "mcq") {
    const isCorrect =
      question.correctOption !== null &&
      answer.selectedOption !== null &&
      answer.selectedOption === question.correctOption;
    return withLocalScoring(
      question,
      answer,
      {
        isCorrect,
        info: {
          correctOption: question.correctOption,
          correct_option: question.correctOption,
          explanation: question.explanation,
        },
      },
      sourceType,
    );
  }

  if (question.questionType === "msq") {
    const submitted = sortedNumbers(answer.selectedOptions);
    const expected = sortedNumbers(question.correctOptions);
    const isCorrect = expected.length > 0 && JSON.stringify(submitted) === JSON.stringify(expected);
    const isPartial =
      !isCorrect &&
      submitted.length > 0 &&
      expected.length > 0 &&
      submitted.every((option) => expected.includes(option));
    const creditAwarded = isCorrect ? 1 : isPartial ? Number((submitted.length / expected.length).toFixed(3)) : 0;
    return withLocalScoring(
      question,
      answer,
      {
        isCorrect,
        creditAwarded,
        info: {
          correctOptions: question.correctOptions,
          correct_options: question.correctOptions,
          explanation: question.explanation,
        },
      },
      sourceType,
    );
  }

  if (question.questionType === "numerical") {
    // G1 + G2 (mirror of grader-service compare_numeric / compare_quantities):
    // one strictly parsed number on each side; tolerance is the teacher's
    // explicit value (0 ⇒ exact) or the stated precision of the expected
    // answer — never a 1% default.
    const numeric = gradeNumericText({
      expectedText: question.answerSpec?.expectedValue ?? question.answerText,
      submittedText: answer.answerText,
      question,
    });
    const reviewHold = numeric.reviewHold && hasResponse(answer);
    return withLocalScoring(
      question,
      answer,
      {
        isCorrect: numeric.isCorrect,
        info: {
          correctAnswerText: question.answerText,
          correct_answer_text: question.answerText,
          tolerance: numeric.tolerance,
          toleranceKind: numeric.kind,
          explanation: question.explanation,
          reasonCodes: numeric.reasonCodes,
          needsReview: reviewHold,
          reviewHold,
        },
      },
      sourceType,
    );
  }

  if (question.questionType === "range") {
    const range = parseRangeAnswer(answer.answerText);
    const expected = parseStrictNumber(question.answerSpec?.expectedValue ?? question.answerText);
    const isCorrect =
      range !== null &&
      expected !== null &&
      expected >= Math.min(range.from, range.to) &&
      expected <= Math.max(range.from, range.to);
    const expectedNotNumeric = expected === null && hasResponse(answer);
    return withLocalScoring(
      question,
      answer,
      {
        isCorrect,
        info: {
          correctAnswerText: question.answerText,
          correct_answer_text: question.answerText,
          explanation: question.explanation,
          reasonCodes: expectedNotNumeric ? ["expected_not_numeric"] : range === null ? ["range_parse_error"] : ["range_compare"],
          needsReview: expectedNotNumeric,
          reviewHold: expectedNotNumeric,
        },
      },
      sourceType,
    );
  }

  if (question.questionType === "matrix_match") {
    // G3: submitted ⊆ expected or the question is wrong; partial = complete rows / rows.
    const policy = scoringPolicyForQuestion(question, sourceType);
    const matrix = gradeMatrixPairs(question.matrixData?.correct_pairs, answer.matrixPairs, policy.partialCreditPolicy ?? "fractional");
    return withLocalScoring(
      question,
      answer,
      {
        isCorrect: matrix.isCorrect,
        creditAwarded: matrix.creditAwarded,
        info: {
          correctPairs: question.matrixData?.correct_pairs ?? [],
          correct_pairs: question.matrixData?.correct_pairs ?? [],
          explanation: question.explanation,
          reasonCodes: [matrix.reason],
        },
      },
      sourceType,
    );
  }

  // G5 (mirror of grader-service symbolic_precheck): a symbolic answer too costly
  // to evaluate is held for review (0 marks) and never compared at all.
  const symbolicSpec = symbolicSpecFor(question);
  const symbolicGuard = symbolicSpec && hasResponse(answer) ? symbolicGuardReason(answer.answerText, symbolicSpec) : null;
  if (symbolicGuard) {
    return withLocalScoring(
      question,
      answer,
      {
        isCorrect: false,
        creditAwarded: 0,
        info: {
          correctAnswerText: question.answerText,
          correct_answer_text: question.answerText,
          explanation: question.explanation,
          reasonCodes: [symbolicGuard],
          needsReview: true,
          reviewHold: true,
        },
      },
      sourceType,
    );
  }

  const semanticMatch = answersMatchAsText(question, answer.answerText);
  const semanticBand = getSemanticBand(semanticMatch.score, semanticMatch.threshold);
  // G4: near_match ⇒ 0.4·ratio, weak_match ⇒ 0 (routes to incorrectMarks).
  const creditAwarded = semanticCreditAwarded(semanticMatch.score, semanticMatch.threshold, semanticMatch.isCorrect);
  return withLocalScoring(
    question,
    answer,
    {
      isCorrect: semanticMatch.isCorrect,
      creditAwarded,
      info: {
        correctAnswerText: question.answerText,
        correct_answer_text: question.answerText,
        explanation: question.explanation,
        semanticScore: Number(semanticMatch.score.toFixed(3)),
        semantic_score: Number(semanticMatch.score.toFixed(3)),
        semanticThreshold: Number(semanticMatch.threshold.toFixed(3)),
        semantic_threshold: Number(semanticMatch.threshold.toFixed(3)),
        semanticBand,
        semantic_band: semanticBand,
        matchMethod: semanticMatch.matchMethod,
        match_method: semanticMatch.matchMethod,
        matchedTerms: semanticMatch.matchedTerms,
        matched_terms: semanticMatch.matchedTerms,
        missingTerms: semanticMatch.missingTerms,
        missing_terms: semanticMatch.missingTerms,
      },
    },
    sourceType,
  );
}

async function gradePracticeAnswer(
  question: StoredQuestion,
  answer: StoredUserAnswer,
  userId: string,
): Promise<GradeResult> {
  const remoteGrade = await gradePracticeAnswerWithService(question, answer, userId);
  if (remoteGrade) {
    return remoteGrade;
  }
  return gradeAnswer(question, answer, "practice");
}

function questionById(store: AppStore, questionId: string): StoredQuestion {
  const question = store.questions.find((entry) => entry.id === questionId);
  if (!question) {
    throw new Error(`Question ${questionId} was not found.`);
  }
  return question;
}

type ResolvedQuestion = {
  question: StoredQuestion;
  source: "store" | "catalog";
};

async function resolvePracticeQuestion(store: AppStore, questionId: string): Promise<ResolvedQuestion> {
  const fromStore = store.questions.find((entry) => entry.id === questionId);
  if (fromStore) {
    return { question: fromStore, source: "store" };
  }

  // Student practice detail + submit: contest imports never resolve here by id
  // (the OGCode listing hides them too), so a hidden import can't be read or
  // graded — no answer-key reveal — through the practice surface.
  const fromCatalog = await getOgcodeCatalogQuestionById(questionId, { visibility: "ogcode" });
  if (fromCatalog) {
    return { question: fromCatalog, source: "catalog" };
  }

  throw new Error(`Question ${questionId} was not found.`);
}

async function getOgcodeQuestionBank(store: AppStore): Promise<StoredQuestion[]> {
  try {
    const catalogQuestions = await listOgcodeCatalogQuestions();
    if (!catalogQuestions.length) {
      return store.questions;
    }

    const questionsById = new Map<string, StoredQuestion>();
    store.questions.forEach((question) => {
      questionsById.set(question.id, question);
    });
    catalogQuestions.forEach((question) => {
      questionsById.set(question.id, question);
    });

    return [...questionsById.values()];
  } catch {
    return store.questions;
  }
}

async function buildQuestionLookup(store: AppStore, questionIds: string[]): Promise<Map<string, StoredQuestion>> {
  const lookup = new Map<string, StoredQuestion>();

  questionIds.forEach((questionId) => {
    const question = store.questions.find((entry) => entry.id === questionId);
    if (question) {
      lookup.set(questionId, question);
    }
  });

  const missingIds = questionIds.filter((questionId) => !lookup.has(questionId));
  if (missingIds.length) {
    const catalogLookup = await getOgcodeCatalogQuestionMap(missingIds);
    catalogLookup.forEach((question, questionId) => {
      lookup.set(questionId, question);
    });
  }

  // Phase 15: ids still unresolved after store + ogcode are Question-Bag
  // (`content.questions`) ids carried by mixed-source teacher tests. Resolving
  // them here closes the gap where workspace_bag questions silently dropped on
  // take/grade. No extra query for the common case (nothing left missing).
  const stillMissingIds = questionIds.filter((questionId) => !lookup.has(questionId));
  if (stillMissingIds.length) {
    const contentLookup = await getContentQuestionStoredMap(stillMissingIds);
    contentLookup.forEach((question, questionId) => {
      lookup.set(questionId, question);
    });
  }

  return lookup;
}

type OgcodeAttemptState = {
  attemptedIds: Set<string>;
  solvedIds: Set<string>;
  /** Practice questions that are over for the student (only loaded for "fresh"). */
  finishedIds?: Set<string>;
};

export type OgcodeStatusFilter = "solved" | "unsolved" | "fresh";

async function buildOgcodeAttemptState(store: AppStore, userId: string): Promise<OgcodeAttemptState> {
  const attemptedIds = new Set<string>();
  const solvedIds = new Set<string>();

  if (isUserPostgresConfigured()) {
    try {
      const dbState = await getOgcodeProgressForUser(userId);
      dbState.attemptedIds.forEach((id) => attemptedIds.add(id));
      dbState.solvedIds.forEach((id) => solvedIds.add(id));
    } catch (error) {
      console.error("[assessments] Failed to fetch OGCode progress from Postgres:", error);
    }
  }

  store.practiceAttempts.forEach((attempt) => {
    if (attempt.userId !== userId) {
      return;
    }

    attemptedIds.add(attempt.questionId);
    if (attempt.isCorrect) {
      solvedIds.add(attempt.questionId);
    }
  });

  return { attemptedIds, solvedIds };
}

function normalizeOgcodeStatusFilter(status: string | null | undefined): OgcodeStatusFilter | null {
  if (status === "solved" || status === "unsolved" || status === "fresh") {
    return status;
  }
  return null;
}

function normalizeOgcodeChaptersFilter(chapters: string[] | null | undefined): string[] {
  return (chapters ?? []).map((entry) => String(entry ?? "").trim()).filter(Boolean);
}

function matchesOgcodeSearch(question: StoredQuestion, rawSearch: string | null | undefined): boolean {
  const search = String(rawSearch ?? "").trim().toLowerCase();
  if (!search) {
    return true;
  }

  const haystack = [
    question.text,
    question.chapter,
    question.concept,
    ...(Array.isArray(question.tags) ? question.tags : question.tags ? [String(question.tags)] : []),
  ]
    .join(" ")
    .toLowerCase();

  return haystack.includes(search);
}

function matchesOgcodeStatus(
  questionId: string,
  status: OgcodeStatusFilter | null,
  attemptState: OgcodeAttemptState,
): boolean {
  if (!status) {
    return true;
  }
  if (status === "solved") {
    return attemptState.solvedIds.has(questionId);
  }
  if (status === "fresh" && attemptState.finishedIds?.has(questionId)) {
    return false;
  }
  return !attemptState.solvedIds.has(questionId);
}

function matchesLocalOgcodeQuestion(
  question: StoredQuestion,
  filters: OgcodeQuestionListFilters,
  attemptState: OgcodeAttemptState,
): boolean {
  const subject = filters.subject ? normalizeSubject(filters.subject) : null;
  const difficulty = filters.difficulty ? normalizeDifficulty(filters.difficulty) : null;
  const type = filters.type ? String(filters.type).trim().toLowerCase() : null;
  const chapters = normalizeOgcodeChaptersFilter(filters.chapters);
  const status = normalizeOgcodeStatusFilter(filters.status);
  // Hierarchy cascade filters — the local-fixture path previously ignored these,
  // so dev/test fixtures leaked through subjects/classes/occurrences/concepts
  // filters that the catalog path (SQL) enforced. Mirror them here.
  const subjects = (filters.subjects ?? []).map((s) => normalizeSubject(String(s))).filter(Boolean);
  const classes = (filters.classes ?? []).map(Number).filter((n) => Number.isFinite(n));
  const occurrences = (filters.occurrences ?? []).map((o) => String(o).trim().toLowerCase()).filter(Boolean);
  const concepts = (filters.concepts ?? []).map((c) => String(c).trim()).filter(Boolean);

  if (subject && question.subject !== subject) {
    return false;
  }
  if (subjects.length && !subjects.includes(question.subject)) {
    return false;
  }
  if (difficulty && question.difficulty !== difficulty) {
    return false;
  }
  if (type && question.questionType !== type) {
    return false;
  }
  if (chapters.length && !chapters.includes(question.chapter)) {
    return false;
  }
  if (classes.length && (question.classLevel == null || !classes.includes(question.classLevel))) {
    return false;
  }
  // Exam/occurrence uses containment to match family values ("JEE") against
  // year/variant-suffixed rows ("JEE (2020)"), same as the SQL ILIKE clause.
  if (occurrences.length) {
    const occ = (question.occurrence ?? "").toLowerCase();
    if (!occ || !occurrences.some((o) => occ.includes(o))) {
      return false;
    }
  }
  if (concepts.length && !concepts.includes(question.concept)) {
    return false;
  }
  if (filters.pyqOnly && question.previousYearQuestion !== "YES") {
    return false;
  }
  if (filters.contributedOnly && !question.isContributed) {
    return false;
  }
  if (!matchesOgcodeSearch(question, filters.search)) {
    return false;
  }
  return matchesOgcodeStatus(question.id, status, attemptState);
}

function serializeOgcodeQuestionPreview(
  question: StoredQuestion,
  attemptState: OgcodeAttemptState,
): PracticeQuestion {
  const attempted = attemptState.attemptedIds.has(question.id);
  const isSolved = attemptState.solvedIds.has(question.id);

  return {
    id: question.id,
    text: question.text,
    difficulty: question.difficulty,
    subject: question.subject,
    concept: question.concept,
    chapter: question.chapter,
    isSolved,
    status: isSolved ? "solved" : attempted ? "attempted" : "unattempted",
    attempted,
    questionType: question.questionType,
    tags: question.tags ?? undefined,
    frequency: question.frequency,
    acceptance_rate: Number(question.acceptanceRate.toFixed(1)),
    // Exam provenance for the card badge ("JEE (2020)" / "NEET (2019)").
    occurrence: question.occurrence ?? undefined,
    previousYearQuestion: question.previousYearQuestion ?? undefined,
  };
}

function clampOgcodePageSize(limit: number | null | undefined): number {
  if (!Number.isFinite(limit)) {
    return 60;
  }

  return Math.min(120, Math.max(1, Math.trunc(limit as number)));
}

function testById(store: AppStore, testId: string): StoredTest {
  const test = store.tests.find((entry) => entry.id === testId);
  if (!test) {
    throw new Error(`Test ${testId} was not found.`);
  }
  return test;
}

function computeAveragePercentage(results: StoredTestResult[]): number | null {
  if (!results.length) {
    return null;
  }
  const average = results.reduce((sum, result) => sum + result.percentage, 0) / results.length;
  return Math.round(average);
}

export function serializeQuestion(
  store: AppStore,
  userId: string,
  question: StoredQuestion,
  options: SerializeQuestionOptions = true,
) {
  const { includeCorrectFields, presentationContext } = normalizeSerializeQuestionOptions(options);
  const attempts = store.practiceAttempts.filter(
    (attempt) => attempt.userId === userId && attempt.questionId === question.id,
  );
  const isSolved = attempts.some((attempt) => attempt.isCorrect);
  const isAttempted = attempts.length > 0;
  // Pair each option's text with its optional image and present them TOGETHER,
  // so a per-user option shuffle (OGCode anti-cheat) keeps images aligned.
  const hasOptions = Boolean(question.options?.length);
  const optionPairs = hasOptions
    ? question.options!.map((text, i) => ({ text, image: question.optionImages?.[i] ?? null }))
    : [];
  const presentedPairs =
    presentationContext && isPresentedChoiceQuestion(question) && hasOptions
      ? presentOptions(optionPairs, {
          userId,
          scope: presentationContext.scope,
          assessmentId: presentationContext.assessmentId,
          questionId: question.id,
          attemptKey: presentationContext.attemptKey,
        })
      : { options: hasOptions ? optionPairs : undefined, presentationId: undefined };
  const presented = {
    options: presentedPairs.options ? presentedPairs.options.map((p) => p.text) : undefined,
    presentationId: presentedPairs.presentationId,
  };
  const presentedOptionImages =
    presentedPairs.options && presentedPairs.options.some((p) => p.image)
      ? presentedPairs.options.map((p) => p.image)
      : undefined;
  const matrixData = question.matrixData
    ? {
        ...question.matrixData,
        correct_pairs: includeCorrectFields ? question.matrixData.correct_pairs : [],
      }
    : undefined;

  const base = {
    id: question.id,
    text: question.text,
    options: presented.options,
    optionImages: presentedOptionImages?.map((u) => toAbsoluteMediaUrl(u)),
    presentationId: presented.presentationId,
    presentation_id: presented.presentationId,
    correctOption: includeCorrectFields ? question.correctOption : undefined,
    correct_option: includeCorrectFields ? question.correctOption : undefined,
    correctOptions: includeCorrectFields ? question.correctOptions : undefined,
    correct_options: includeCorrectFields ? question.correctOptions : undefined,
    answerText: includeCorrectFields ? question.answerText : undefined,
    answer_text: includeCorrectFields ? question.answerText : undefined,
    matrixData: matrixData,
    matrix_data: matrixData,
    explanation: includeCorrectFields ? question.explanation : undefined,
    hint: question.hint ?? undefined,
    subject: question.subject,
    chapter: question.chapter,
    concept: question.concept,
    difficulty: question.difficulty,
    image: toAbsoluteMediaUrl(question.image) ?? undefined,
    tags: question.tags ?? undefined,
    questionType: question.questionType,
    question_type: question.questionType,
    acceptanceRate: Number(question.acceptanceRate.toFixed(1)),
    acceptance_rate: Number(question.acceptanceRate.toFixed(1)),
    totalCorrect: question.totalCorrect,
    total_correct: question.totalCorrect,
    frequency: question.frequency,
    attempted: isAttempted,
    attemptCount: attempts.length,
    attempt_count: attempts.length,
    isSolved: isSolved,
    status: isSolved ? "solved" : isAttempted ? "attempted" : "unattempted",
    // Institute hallmark (Admin Control Plane) — carried through for the badge.
    isContributed: question.isContributed ?? false,
    attributionName: question.attributionName ?? undefined,
    attributionLogoUrl: question.attributionLogoUrl ?? undefined,
    contributorWorkspaceId: question.contributorWorkspaceId ?? undefined,
    occurrence: question.occurrence ?? undefined,
    classLevel: question.classLevel ?? undefined,
    previousYearQuestion: question.previousYearQuestion ?? undefined,
  };

  return base;
}

function resolveStoredAssessmentQuestions(
  store: AppStore,
  questionIds: string[],
  declaredTotalQuestions?: number | null,
) {
  const questionMap = new Map(store.questions.map((question) => [question.id, question]));
  const questions = questionIds
    .map((questionId) => questionMap.get(questionId))
    .filter((question): question is StoredQuestion => Boolean(question));
  const metadata = validateResolvedAssessmentQuestions({
    declaredTotalQuestions,
    questionIds,
    resolvedQuestionIds: questions.map((question) => question.id),
  });
  return { questions, metadata };
}

type ResolutionMetadataPayload = {
  totalQuestions: number;
  total_questions: number;
  declaredTotalQuestions: number | null;
  declared_total_questions: number | null;
  missingQuestionIds: string[];
  missing_question_ids: string[];
  degraded: boolean;
  degradedReason: string | null;
  degraded_reason: string | null;
};

function attachResolutionMetadata<T extends Record<string, unknown>>(
  payload: T,
  metadata: AssessmentResolutionMetadata,
): T & ResolutionMetadataPayload {
  return {
    ...payload,
    totalQuestions: metadata.resolvedTotalQuestions,
    total_questions: metadata.resolvedTotalQuestions,
    declaredTotalQuestions: metadata.declaredTotalQuestions,
    declared_total_questions: metadata.declaredTotalQuestions,
    missingQuestionIds: metadata.missingQuestionIds,
    missing_question_ids: metadata.missingQuestionIds,
    degraded: metadata.degraded,
    degradedReason: metadata.degradedReason,
    degraded_reason: metadata.degradedReason,
  };
}

export function serializeTest(store: AppStore, userId: string, test: StoredTest) {
  const results = store.testResults
    .filter((result) => result.userId === userId && result.testId === test.id)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const isCustom = Boolean(test.createdBy);
  const presentationContext: QuestionPresentationContext = {
    scope: isCustom ? "custom-test" : "test",
    assessmentId: test.id,
    attemptKey: String(results.length + 1),
  };
  const resolved = resolveStoredAssessmentQuestions(store, test.questionIds, test.totalQuestions);
  const questions = resolved.questions.map((question) =>
    serializeQuestion(store, userId, question, {
      includeCorrectFields: false,
      presentationContext,
    }),
  );
  const averageScore = computeAveragePercentage(results);
  const allScores = results.map((result) => result.percentage);

  return attachResolutionMetadata({
    id: test.id,
    title: test.title,
    description: test.description,
    subject: test.subject,
    chapter: test.chapter ?? undefined,
    difficulty: test.difficulty,
    duration: test.duration,
    isPremium: test.isPremium,
    is_premium: test.isPremium,
    isCustom,
    is_custom: isCustom,
    questions,
    attempted: results.length > 0,
    score: averageScore,
    attemptCount: results.length,
    attempt_count: results.length,
    allScores,
    all_scores: allScores,
  }, resolved.metadata);
}

export function serializeTestPreview(store: AppStore, userId: string, test: StoredTest) {
  const results = store.testResults
    .filter((result) => result.userId === userId && result.testId === test.id)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const averageScore = computeAveragePercentage(results);
  const allScores = results.map((result) => result.percentage);
  const isCustom = Boolean(test.createdBy);
  const resolved = resolveStoredAssessmentQuestions(store, test.questionIds, test.totalQuestions);

  return attachResolutionMetadata({
    id: test.id,
    title: test.title,
    description: test.description,
    subject: test.subject,
    chapter: test.chapter ?? undefined,
    difficulty: test.difficulty,
    duration: test.duration,
    isPremium: test.isPremium,
    is_premium: test.isPremium,
    isCustom,
    is_custom: isCustom,
    ...buildTestClassificationFields({ title: test.title, description: test.description, isCustom }),
    attempted: results.length > 0,
    score: averageScore ?? undefined,
    attemptCount: results.length,
    attempt_count: results.length,
    allScores,
    all_scores: allScores,
  }, resolved.metadata);
}

export function serializeResult(result: StoredTestResult) {
  return {
    id: result.id,
    testId: result.testId,
    test_id: result.testId,
    score: result.score,
    percentage: result.percentage,
    correctAnswers: result.correctAnswers,
    correct_answers: result.correctAnswers,
    wrongAnswers: result.wrongAnswers,
    wrong_answers: result.wrongAnswers,
    unattempted: result.unattempted,
    timeTaken: result.timeTaken,
    time_taken: result.timeTaken,
    answers: result.answers,
    weakAreas: result.weakAreas,
    weak_areas: result.weakAreas,
    strongAreas: result.strongAreas,
    strong_areas: result.strongAreas,
    aiAnalysis: result.aiAnalysis,
    ai_analysis: result.aiAnalysis,
    subjectStats: result.subjectStats,
    subject_stats: result.subjectStats,
    isMalpractice: result.isMalpractice,
    is_malpractice: result.isMalpractice,
    degraded: result.degraded ?? false,
    degradedReason: result.degradedReason ?? null,
    degraded_reason: result.degradedReason ?? null,
    analysisStatus: "complete",
    analysis_status: "complete",
    analysisError: null,
    analysis_error: null,
    createdAt: result.createdAt,
    created_at: result.createdAt,
  };
}

async function serializePersistedCustomTest(
  store: AppStore,
  userId: string,
  test: PersistedCustomTestRecord,
) {
  const questionLookup = await buildQuestionLookup(store, test.questionIds);
  return serializePersistedCustomTestWithLookup(store, userId, test, questionLookup);
}

function serializePersistedCustomTestWithLookup(
  store: AppStore,
  userId: string,
  test: PersistedCustomTestRecord,
  questionLookup: Map<string, StoredQuestion>,
) {
  const presentationContext: QuestionPresentationContext = {
    scope: "custom-test",
    assessmentId: test.id,
    attemptKey: String(test.attemptCount + 1),
  };
  const questions = test.questionIds
    .map((questionId) => questionLookup.get(questionId))
    .filter((question): question is StoredQuestion => Boolean(question))
    .map((question) =>
      serializeQuestion(store, userId, question, {
        includeCorrectFields: false,
        presentationContext,
      }),
    );
  const metadata = validateResolvedAssessmentQuestions({
    declaredTotalQuestions: test.questionCount,
    questionIds: test.questionIds,
    resolvedQuestionIds: questions.map((question) => question.id),
  });

  return attachResolutionMetadata({
    id: test.id,
    title: test.title,
    description: test.description,
    subject: test.subject,
    chapter: test.chapter ?? undefined,
    difficulty: test.difficulty,
    duration: test.durationMinutes,
    isPremium: false,
    is_premium: false,
    isCustom: true,
    is_custom: true,
    questions,
    attempted: test.attemptCount > 0,
    score: test.averageScore,
    attemptCount: test.attemptCount,
    attempt_count: test.attemptCount,
    allScores: test.allScores,
    all_scores: test.allScores,
    focusTopics: test.focusTopics,
    focus_topics: test.focusTopics,
    generationSummary: test.generationSummary,
    generation_summary: test.generationSummary,
    recommendedTimePerQuestionSeconds: test.recommendedTimePerQuestionSeconds,
    recommended_time_per_question_seconds: test.recommendedTimePerQuestionSeconds,
    createdAt: test.createdAt,
    created_at: test.createdAt,
    // Full-length mocks: the taker renders section headers, per-question marks
    // and the adaptation banner from these. Null for free-form custom tests.
    examPreset: test.examPreset,
    exam_preset: test.examPreset,
    blueprint: test.blueprint,
    questionMarking: test.questionMarking,
    question_marking: test.questionMarking,
  }, metadata);
}

function serializePersistedCustomTestPreview(test: PersistedCustomTestRecord, resolvedQuestionIds = test.questionIds) {
  const metadata = validateResolvedAssessmentQuestions({
    declaredTotalQuestions: test.questionCount,
    questionIds: test.questionIds,
    resolvedQuestionIds,
  });

  return attachResolutionMetadata({
    id: test.id,
    title: test.title,
    description: test.description,
    subject: test.subject,
    chapter: test.chapter ?? undefined,
    difficulty: test.difficulty,
    duration: test.durationMinutes,
    isPremium: false,
    is_premium: false,
    isCustom: true,
    is_custom: true,
    ...buildTestClassificationFields({ title: test.title, description: test.description, isCustom: true }),
    attempted: test.attemptCount > 0,
    score: test.averageScore ?? undefined,
    attemptCount: test.attemptCount,
    attempt_count: test.attemptCount,
    allScores: test.allScores,
    all_scores: test.allScores,
    examPreset: test.examPreset,
    exam_preset: test.examPreset,
  }, metadata);
}

function serializePersistedResult(result: PersistedTestResultRecord) {
  return {
    id: result.id,
    testId: result.testId,
    test_id: result.testId,
    score: result.score,
    // Full-length mocks are scored out of the exam's own total (300 / 198 / 720);
    // without the denominator the score reads as a bare number.
    totalMarks: result.totalMarks,
    total_marks: result.totalMarks,
    percentage: result.percentage,
    correctAnswers: result.correctAnswers,
    correct_answers: result.correctAnswers,
    wrongAnswers: result.wrongAnswers,
    wrong_answers: result.wrongAnswers,
    unattempted: result.unattempted,
    timeTaken: result.timeTaken,
    time_taken: result.timeTaken,
    answers: result.answers,
    weakAreas: result.weakAreas,
    weak_areas: result.weakAreas,
    strongAreas: result.strongAreas,
    strong_areas: result.strongAreas,
    aiAnalysis: result.aiAnalysis,
    ai_analysis: result.aiAnalysis,
    subjectStats: result.subjectStats,
    subject_stats: result.subjectStats,
    isMalpractice: result.isMalpractice,
    is_malpractice: result.isMalpractice,
    degraded: result.degraded ?? false,
    degradedReason: result.degradedReason ?? null,
    degraded_reason: result.degradedReason ?? null,
    analysisStatus: result.analysisStatus ?? "complete",
    analysis_status: result.analysisStatus ?? "complete",
    analysisError: result.analysisError ?? null,
    analysis_error: result.analysisError ?? null,
    createdAt: result.createdAt,
    created_at: result.createdAt,
  };
}

async function serializePersistedDppPlan(
  store: AppStore,
  userId: string,
  plan: PersistedDppPlanRecord,
  latestAttempt: PersistedDppAttemptRecord | null,
) {
  const [lookup, resultsByPlan] = await Promise.all([
    buildQuestionLookup(store, plan.questionIds),
    listDppQuestionResultsForPlans(userId, [plan.id]).catch(() => new Map()),
  ]);
  return serializePersistedDppPlanWithLookup(
    store,
    userId,
    plan,
    latestAttempt,
    lookup,
    resultsByPlan.get(plan.id) ?? [],
  );
}

/**
 * Per-question progress the STUDENT sees: which questions they have already
 * answered, whether each was right, and the running score.
 *
 * A DPP is never submitted, so without this the palette is rebuilt from client
 * state alone and reopening a set shows every question as untouched — which is
 * how a student ends up re-answering questions expecting the score to climb.
 * Only the first answer to a question is ever scored, so that expectation has
 * to be corrected in the UI, not just in the data.
 */
export function buildDppProgress(
  questionIds: readonly string[],
  results: readonly DppQuestionResultRecord[],
) {
  const byQuestion = new Map(results.map((row) => [row.questionId, row]));
  const attempted = questionIds
    .map((questionId) => {
      const row = byQuestion.get(questionId);
      return row
        ? {
            questionId,
            isCorrect: row.isCorrect,
            marksAwarded: row.marksAwarded,
            maxMarks: row.maxMarks,
          }
        : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const score = attempted.reduce((sum, entry) => sum + entry.marksAwarded, 0);
  const marksAttempted = attempted.reduce((sum, entry) => sum + entry.maxMarks, 0);
  return {
    attempted,
    questionsAttempted: attempted.length,
    questionsTotal: questionIds.length,
    correctCount: attempted.filter((entry) => entry.isCorrect).length,
    score: Math.round(score * 100) / 100,
    marksAttempted: Math.round(marksAttempted * 100) / 100,
    accuracy: marksAttempted > 0 ? Math.round((score / marksAttempted) * 1000) / 10 : null,
  };
}

function serializePersistedDppPlanWithLookup(
  store: AppStore,
  userId: string,
  plan: PersistedDppPlanRecord,
  latestAttempt: PersistedDppAttemptRecord | null,
  lookup: Map<string, StoredQuestion>,
  questionResults: readonly DppQuestionResultRecord[] = [],
) {
  const presentationContext: QuestionPresentationContext = {
    scope: "dpp",
    assessmentId: plan.id,
    attemptKey: latestAttempt?.id ?? "first",
  };
  const questions = plan.questionIds
    .map((questionId) => lookup.get(questionId))
    .filter((question): question is StoredQuestion => Boolean(question))
    .map((question) =>
      serializeQuestion(store, userId, question, {
        includeCorrectFields: false,
        presentationContext,
      }),
    );

  return {
    id: plan.id,
    title: plan.title,
    subject: plan.subject,
    summary: plan.summary,
    questions,
    generatedFrom: plan.generatedFrom,
    generated_from: plan.generatedFrom,
    provenanceNote: plan.provenanceNote,
    provenance_note: plan.provenanceNote,
    // Teacher test → batch DPP: drives the highlighted institute-branded card.
    origin: plan.origin,
    teacherDisplayName: plan.teacherDisplayName,
    teacher_display_name: plan.teacherDisplayName,
    teacherLogoUrl: plan.teacherLogoUrl,
    teacher_logo_url: plan.teacherLogoUrl,
    expiresAt: plan.expiresAt,
    expires_at: plan.expiresAt,
    // "Institute mode" — student sees all questions at once.
    showAllQuestions: plan.showAllQuestions,
    show_all_questions: plan.showAllQuestions,
    // The student's own running record for this DPP.
    progress: buildDppProgress(plan.questionIds, questionResults),
    createdAt: plan.createdAt,
    created_at: plan.createdAt,
    completed: plan.completed,
    weakTopics: plan.weakTopics,
    weak_topics: plan.weakTopics,
    duration: plan.durationMinutes,
    duration_minutes: plan.durationMinutes,
    targetQuestionCount: plan.targetQuestionCount,
    target_question_count: plan.targetQuestionCount,
    sequence: plan.sequence,
    latestAttempt: latestAttempt
      ? {
          id: latestAttempt.id,
          summary: latestAttempt.summary,
          recommendations: latestAttempt.recommendations,
          resolvedTopics: latestAttempt.resolvedTopics,
          resolved_topics: latestAttempt.resolvedTopics,
          stillWeakTopics: latestAttempt.stillWeakTopics,
          still_weak_topics: latestAttempt.stillWeakTopics,
          progressScore: latestAttempt.progressScore,
          progress_score: latestAttempt.progressScore,
          completed: latestAttempt.completed,
          analysisStatus: latestAttempt.analysisStatus ?? "complete",
          analysis_status: latestAttempt.analysisStatus ?? "complete",
          analysisError: latestAttempt.analysisError ?? null,
          analysis_error: latestAttempt.analysisError ?? null,
          createdAt: latestAttempt.createdAt,
          created_at: latestAttempt.createdAt,
        }
      : null,
  };
}

function listTestsFallback(store: AppStore, user: StoredUser) {
  return store.tests.map((test) => serializeTest(store, user.id, test));
}

function listTestPreviewsFallback(store: AppStore, user: StoredUser) {
  return store.tests.map((test) => serializeTestPreview(store, user.id, test));
}

function getTestDetailFallback(store: AppStore, user: StoredUser, testId: string) {
  return serializeTest(store, user.id, testById(store, testId));
}

/**
 * Degraded-path (no analytics-service) question selection, queried directly
 * against the OGCode Postgres catalog: class/exam are hard constraints,
 * chapter is dropped and topped up from the rest of the subject when short.
 * No persistence — shared by createCustomTestFallback (the student-test
 * degraded path) and the room auto-select flow, which needs the same
 * selection without ever creating a legacy StoredTest.
 *
 * Deliberately does NOT read AppStore.questions — that collection is always
 * empty (OGCode moved entirely to Postgres; see the seed-time comment in
 * legacy/store.ts), so a filter over it can never return a match. An earlier
 * version of this function did exactly that and threw "No questions matched"
 * unconditionally whenever the primary analytics-service path failed.
 */
async function selectCustomTestQuestions(
  payload: CustomTestPayload,
  /**
   * Subjects the requesting student may draw from (entitlements ∩ study mode),
   * or `null` for no restriction. Critically this also constrains the MIXED
   * case: with no explicit subject pick the query is otherwise unfiltered, so a
   * JEE-mode "mixed" test would happily include Biology.
   */
  allowedSubjects: string[] | null = null,
) {
  // Accept multi-select `subjects`, falling back to the legacy single `subject`.
  const rawSubjects = payload.subjects?.length
    ? payload.subjects
    : (payload.subject && payload.subject !== "mixed" && payload.subject !== "all" ? [payload.subject] : []);
  const requested = rawSubjects.map((s) => normalizeSubject(String(s ?? "").toLowerCase())).filter(Boolean);
  const subjects = allowedSubjects == null
    ? requested
    : (requested.length
        ? requested.filter((s) => allowedSubjects.includes(s))
        : allowedSubjects);
  const isMixedSubject = requested.length === 0;
  // Representative subject label for the test title (single subject → its name).
  const subject = subjects.length === 1 ? subjects[0] : "mixed";

  // No difficulty sent (app builds before 20026) means every level, like the website's "all".
  const difficultyValue = (payload.difficulty ?? "all").toLowerCase();
  const difficulty = difficultyValue === "all" ? null : normalizeDifficulty(difficultyValue);
  // Accept multi-select `chapters`, falling back to the legacy single `chapter`.
  const chapters = (payload.chapters?.length ? payload.chapters : (payload.chapter ? [payload.chapter] : []))
    .map((c) => String(c ?? "").trim())
    .filter(Boolean);
  // Representative label for the test title (single chapter → its name; else null).
  const chapter = chapters.length === 1 ? chapters[0] : "";
  // Multi-select classes/exams, falling back to the legacy singles.
  const classes = (payload.class_levels?.length ? payload.class_levels : (payload.class_level != null ? [payload.class_level] : []))
    .map((c) => Math.trunc(Number(c)))
    .filter((c) => Number.isFinite(c) && c > 0);
  const exams = (payload.exams?.length ? payload.exams : (payload.exam ? [payload.exam] : []))
    .map((e) => String(e ?? "").trim())
    .filter(Boolean);
  // Subject-wise question load: canonical subject → count (1..500). Scope it to
  // the subjects this student may draw from (entitlements ∩ study mode); a count
  // for a non-entitled subject is dropped rather than honoured. When present it
  // supersedes the single `question_count` and drives a per-subject selection.
  const scopedSubjectCounts: SubjectCounts = {};
  {
    const rawCounts = clampSubjectCounts(payload.subject_question_counts ?? null);
    for (const [subj, n] of Object.entries(rawCounts) as [Subject, number][]) {
      if (allowedSubjects == null || allowedSubjects.includes(subj)) {
        scopedSubjectCounts[subj] = n;
      }
    }
  }
  const perSubjectMode = Object.keys(scopedSubjectCounts).length > 0;
  const secondsPerQuestion =
    payload.seconds_per_question != null ? clampSecondsPerQuestion(payload.seconds_per_question) : null;

  // In per-subject mode the effective subject list and total come from the map;
  // otherwise fall back to the single-total behaviour (clamped 1..50).
  const effectiveSubjects: string[] = perSubjectMode ? Object.keys(scopedSubjectCounts) : subjects;
  const questionCount = perSubjectMode
    ? Object.values(scopedSubjectCounts).reduce<number>((sum, n) => sum + (n ?? 0), 0)
    : Math.max(1, Math.min(50, Number(payload.question_count ?? 10)));
  const durationOverride = payload.duration_minutes != null ? Math.trunc(Number(payload.duration_minutes)) : null;

  // subject/class/exam are hard constraints (never relaxed below), same as the
  // analytics-service's primary path — only chapter(s) are dropped to top up.
  const baseFilters = {
    subjects: effectiveSubjects.length ? effectiveSubjects : null,
    difficulty,
    classes: classes.length ? classes : undefined,
    occurrences: exams.length ? exams : undefined,
  };

  const seenIds = new Set<string>();
  const collect = async (extra: Record<string, unknown>, limit: number) => {
    if (limit <= 0) return [] as Awaited<ReturnType<typeof listOgcodeCatalogQuestionPage>>["items"];
    const page = await listOgcodeCatalogQuestionPage({
      ...baseFilters,
      ...extra,
      excludeIds: [...seenIds],
      limit,
      offset: 0,
    });
    return page.items;
  };

  const selected: Awaited<ReturnType<typeof collect>> = [];
  const chapterExtra = { chapters: chapters.length ? chapters : undefined };

  if (perSubjectMode) {
    // Subject-wise load: each chosen subject gets EXACTLY its requested count
    // (Physics=N, Chemistry=N, Biology=2N on NEET etc — the caller already did
    // that arithmetic). Fetch per subject with a chapter-drop top-up so a thin
    // chapter still fills from the same subject; grouped by subject below.
    for (const subj of effectiveSubjects) {
      const target = scopedSubjectCounts[subj as Subject] ?? 0;
      if (target <= 0) continue;
      let took = 0;
      const primary = await collect({ ...chapterExtra, subjects: [subj] }, target);
      for (const q of primary) {
        if (took >= target) break;
        if (seenIds.has(q.id)) continue;
        selected.push(q);
        seenIds.add(q.id);
        took++;
      }
      // Short in the chosen chapter(s)? Top up from any chapter in this subject.
      if (took < target && chapters.length) {
        const more = await collect({ subjects: [subj] }, target - took);
        for (const q of more) {
          if (took >= target) break;
          if (seenIds.has(q.id)) continue;
          selected.push(q);
          seenIds.add(q.id);
          took++;
        }
      }
    }
  } else if (subjects.length > 1) {
    // A single LIMIT query over the union orders by source_index and clusters
    // into whichever subject sorts first — so it returns only one subject's
    // questions. Fetch each subject's share separately so every chosen subject
    // is represented with a fair count (grouped-by-subject ordering applied
    // below, so the CBT view keeps all of one subject together).
    const perSubject = Math.ceil(questionCount / subjects.length);
    const buckets: Awaited<ReturnType<typeof collect>>[] = [];
    for (const subj of subjects) {
      const items = await collect({ ...chapterExtra, subjects: [subj] }, perSubject);
      const fresh = items.filter((q) => !seenIds.has(q.id));
      fresh.forEach((q) => seenIds.add(q.id));
      buckets.push(fresh);
    }
    // Round-robin to pick a BALANCED set (fair counts when buckets are uneven),
    // then group below so the stored order is subject-by-subject.
    let i = 0;
    while (selected.length < questionCount && buckets.some((b) => b.length)) {
      const bucket = buckets[i % buckets.length];
      const q = bucket.shift();
      if (q) selected.push(q);
      i++;
    }
  } else {
    const items = await collect(chapterExtra, questionCount);
    for (const q of items) {
      if (seenIds.has(q.id)) continue;
      selected.push(q);
      seenIds.add(q.id);
    }
  }

  // Top up (drop chapters, keep subject/class/exam) to reach the target count —
  // the same "drop chapter, keep everything else" broaden step the primary
  // analytics-service path already does. Skipped in per-subject mode, where each
  // subject was already topped up to its own target above (a global top-up would
  // over-fill whichever subject happens to have the most spare questions).
  if (!perSubjectMode && selected.length < questionCount) {
    const topUp = await collect({}, questionCount - selected.length);
    for (const question of topUp) {
      if (selected.length >= questionCount) break;
      if (seenIds.has(question.id)) continue;
      selected.push(question);
      seenIds.add(question.id);
    }
  }

  // Group the final questions by subject so the test presents all of one
  // subject together (a CBT section) instead of toggling subject every question
  // as you press Next. Preserve the requested subject order; any extra subjects
  // pulled in by the top-up broaden step are grouped after, in first-seen order.
  const orderingSubjects = perSubjectMode ? effectiveSubjects : subjects;
  const grouped = (() => {
    if (selected.length <= 1) return selected;
    const order = new Map<string, number>();
    orderingSubjects.forEach((s, idx) => order.set(normalizeSubject(s), idx));
    let nextRank = orderingSubjects.length;
    const rankOf = (q: (typeof selected)[number]) => {
      const key = normalizeSubject(String(q.subject ?? ""));
      if (!order.has(key)) order.set(key, nextRank++);
      return order.get(key)!;
    };
    // Stable sort by subject rank (keeps within-subject order intact).
    return selected
      .map((q, idx) => ({ q, idx, rank: rankOf(q) }))
      .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
      .map((x) => x.q);
  })();

  // In per-subject mode the label follows the effective subject set; otherwise the
  // requested-subject label computed above.
  const labelSubject = perSubjectMode
    ? (effectiveSubjects.length === 1 ? normalizeSubject(effectiveSubjects[0]) : "mixed")
    : isMixedSubject
      ? "mixed"
      : normalizeSubject(subject);

  // Duration: explicit override → per-question timer (subject-wise mode) → legacy
  // auto (3 min/question, min 10). Uses the ACTUAL selected count so a thin bank
  // yields an honest duration.
  const durationMinutes =
    durationOverride && durationOverride > 0
      ? durationOverride
      : secondsPerQuestion != null
        ? Math.max(1, Math.ceil((selected.length * secondsPerQuestion) / 60))
        : Math.max(10, selected.length * 3);

  return {
    selected: grouped,
    subject: labelSubject,
    chapter: chapter || null,
    difficulty: difficulty ?? "medium",
    durationMinutes,
  };
}

async function createCustomTestFallback(
  store: AppStore,
  user: StoredUser,
  payload: CustomTestPayload,
) {
  const scope = await getStudentScope(user.id, user.role);
  // Tests are premium. Checked here as well as in createCustomTest because the
  // fallback is also reached from that function's catch-all, and a free
  // student must never get a paper out of the degraded path either.
  if (scope.premiumLocked) throwPremiumRequired(scope);
  const { selected, subject, chapter, difficulty, durationMinutes } = await selectCustomTestQuestions(
    payload,
    allowedSubjectsForPremiumSurface(scope),
  );

  if (!selected.length) {
    throw new Error("No questions matched that custom test configuration.");
  }

  // The selected questions are OG-Code CATALOG rows, whose ids live in the
  // catalog table, not store.questions. Persist through the same path as the
  // analytics-service branch (analytics.custom_tests) so the attempt/detail
  // resolvers pull them from the catalog. Pushing a legacy StoredTest here
  // would store catalog ids that resolveStoredAssessmentQuestions (store-only)
  // can't find — the multi-chapter "0 questions loaded" bug.
  const generatedId = createId("test");
  const title = `${subject === "mixed" ? "Mixed" : subject[0].toUpperCase() + subject.slice(1)} Custom Test`;
  // Persist the configured per-question timer (default 2 min) so the runner and
  // any re-render reflect the duration the student chose.
  const recommendedTimePerQuestionSeconds =
    payload.seconds_per_question != null ? clampSecondsPerQuestion(payload.seconds_per_question) : 120;

  if (isOgcodePostgresConfigured()) {
    try {
      await persistGeneratedCustomTest({
        id: generatedId,
        userId: user.id,
        subject,
        chapter: chapter || null,
        difficulty,
        title,
        description: chapter
          ? `Custom practice set focused on ${chapter}.`
          : "Custom practice set generated from the question bank.",
        questionIds: selected.map((question) => question.id),
        durationMinutes,
        focusTopics: [],
        generationSummary: "Built from your selected filters across the question bank.",
        recommendedTimePerQuestionSeconds,
      });
      const latest = await getPersistedCustomTest(generatedId, user.id);
      if (latest) {
        return serializePersistedCustomTest(store, user.id, latest);
      }
    } catch (err) {
      console.error("[assessments] custom-test catalog persist failed; using in-store fallback", err instanceof Error ? err.message : err);
    }
  }

  // Last-resort in-memory path (no catalog DB): only usable when the selected
  // questions actually live in store.questions.
  const newTest: StoredTest = {
    id: generatedId,
    title,
    description: chapter ? `Custom practice set focused on ${chapter}.` : "Custom practice set generated from the question bank.",
    subject,
    chapter,
    difficulty,
    duration: durationMinutes,
    totalQuestions: selected.length,
    isPremium: false,
    questionIds: selected.map((question) => question.id),
    createdBy: user.id,
  };

  store.tests.unshift(newTest);
  return serializeTest(store, user.id, newTest);
}

function submitTestFallback(store: AppStore, user: StoredUser, testId: string, payload: TestSubmissionPayload) {
  const test = testById(store, testId);
  const presentationContext: QuestionPresentationContext = {
    scope: test.createdBy ? "custom-test" : "test",
    assessmentId: test.id,
    attemptKey: "legacy-submit",
  };
  const submittedAnswers = payload.answers ?? [];
  const answersMap = new Map<string, StoredUserAnswer>();
  submittedAnswers.forEach((rawAnswer) => {
    const normalized = normalizeAnswer(rawAnswer);
    if (normalized.questionId) {
      answersMap.set(normalized.questionId, normalized);
    }
  });

  let correctAnswers = 0;
  let wrongAnswers = 0;
  let unattempted = 0;
  let score = 0;
  const topicStats: Record<string, { correct: number; total: number }> = {};
  const subjectStats: Record<
    string,
    {
      correct: number;
      incorrect: number;
      unattempted: number;
      total: number;
      timeCorrect: number;
      timeIncorrect: number;
      timeUnattempted: number;
    }
  > = {};
  const userAnswers: StoredUserAnswer[] = [];

  for (const questionId of test.questionIds) {
    const question = questionById(store, questionId);
    const rawAnswer = answersMap.get(questionId) ?? {
      questionId,
      selectedOption: null,
      selectedOptions: null,
      matrixPairs: null,
      answerText: null,
      timeSpent: 0,
      isMarkedForReview: false,
    };
    const { answer } = remapPresentedAnswer(user.id, question, rawAnswer, presentationContext);

    if (!topicStats[question.concept]) {
      topicStats[question.concept] = { correct: 0, total: 0 };
    }
    topicStats[question.concept].total += 1;

    if (!subjectStats[question.subject]) {
      subjectStats[question.subject] = {
        correct: 0,
        incorrect: 0,
        unattempted: 0,
        total: 0,
        timeCorrect: 0,
        timeIncorrect: 0,
        timeUnattempted: 0,
      };
    }
    subjectStats[question.subject].total += 1;

    const grade = gradeAnswer(question, answer, "test");
    const { isCorrect } = grade;
    const answered = hasResponse(answer);
    score += grade.marksAwarded ?? (isCorrect ? 4 : answered ? -1 : 0);

    if (isCorrect) {
      correctAnswers += 1;
      topicStats[question.concept].correct += 1;
      subjectStats[question.subject].correct += 1;
      subjectStats[question.subject].timeCorrect += answer.timeSpent;
      question.totalCorrect += 1;
    } else if (!answered) {
      unattempted += 1;
      subjectStats[question.subject].unattempted += 1;
      subjectStats[question.subject].timeUnattempted += answer.timeSpent;
    } else {
      wrongAnswers += 1;
      subjectStats[question.subject].incorrect += 1;
      subjectStats[question.subject].timeIncorrect += answer.timeSpent;
    }

    question.frequency += 1;
    question.acceptanceRate = question.frequency > 0 ? (question.totalCorrect / question.frequency) * 100 : 0;
    userAnswers.push(answer);
  }

  const totalMarks = test.totalQuestions * 4;
  const percentage = totalMarks > 0 ? Math.max(0, Math.round((score / totalMarks) * 100)) : 0;

  const strongAreas: TopicAccuracy[] = [];
  const weakAreas: TopicAccuracy[] = [];
  Object.entries(topicStats).forEach(([topic, stats]) => {
    const accuracy = Math.round((stats.correct / stats.total) * 100);
    const row = { topic, accuracy };
    if (accuracy > 50) {
      strongAreas.push(row);
    } else {
      weakAreas.push(row);
    }
  });
  strongAreas.sort((left, right) => right.accuracy - left.accuracy);
  weakAreas.sort((left, right) => right.accuracy - left.accuracy);

  const finalSubjectStats: StoredTestResult["subjectStats"] = {};
  Object.entries(subjectStats).forEach(([subject, stats]) => {
    const subScore = stats.correct * 4 - stats.incorrect;
    finalSubjectStats[subject] = {
      score: subScore,
      total_marks: stats.total * 4,
      correct: stats.correct,
      incorrect: stats.incorrect,
      unattempted: stats.unattempted,
      total_qs: stats.total,
      accuracy:
        stats.correct + stats.incorrect > 0
          ? Math.round((stats.correct / (stats.correct + stats.incorrect)) * 100)
          : 0,
      time_spent_correct: stats.timeCorrect,
      time_spent_incorrect: stats.timeIncorrect,
      time_spent_unattempted: stats.timeUnattempted,
      total_time_spent: stats.timeCorrect + stats.timeIncorrect + stats.timeUnattempted,
    };
  });

  const reviewEntries: ReviewEntry[] = userAnswers.flatMap((answer) => {
    const question = questionById(store, answer.questionId);
    const grade = gradeAnswer(question, answer);
    if (!hasResponse(answer)) {
      return [unattemptedReviewEntry(question)];
    }
    return [
      {
        questionId: question.id,
        concept: question.concept,
        status: grade.isCorrect ? ("correct" as const) : ("incorrect" as const),
        error: grade.isCorrect ? "Well Solved / Confirmed" : "Conceptual / Calculation",
        explanation: question.explanation,
        howToApproach: grade.isCorrect
          ? `Keep reinforcing ${question.concept} with one more ${question.difficulty} level problem to lock in the method.`
          : `Review ${question.concept} and repeat ${question.difficulty} level problems.`,
      },
    ];
  });
  const mistakes = reviewEntries
    .filter((entry) => entry.status === "incorrect")
    .map(({ status: _status, ...entry }) => entry);

  const aiSummary =
    correctAnswers > test.totalQuestions / 2
      ? "Good attempt!"
      : "Needs improvement.";

  const result: StoredTestResult = {
    id: createId("result"),
    userId: user.id,
    testId: test.id,
    score,
    percentage,
    correctAnswers,
    wrongAnswers,
    unattempted,
    timeTaken: payload.timeTaken ?? payload.time_taken ?? 0,
    weakAreas,
    strongAreas,
    aiAnalysis: {
      summary:
        weakAreas.length > 0
          ? `${aiSummary} Focus on ${weakAreas.slice(0, 2).map((row) => row.topic).join(", ")}.`
          : aiSummary,
      mistakes,
      reviewEntries,
      recommendations: [
        `Review the ${mistakes.length} answered questions you missed.`,
        "Focus on accuracy before speed.",
        "Repeat one mixed practice set after reviewing the explanations.",
      ],
      dppGenerated: false,
    },
    subjectStats: finalSubjectStats,
    isMalpractice: Boolean(payload.isMalpractice ?? payload.is_malpractice),
    createdAt: new Date().toISOString(),
    answers: userAnswers,
  };

  store.testResults.unshift(result);

  updateUserStreak(store, user.id);
  updateUserStudyTime(user, result.timeTaken);
  const dailyActivity = getOrCreateDailyActivity(store, user.id);
  dailyActivity.questionsPracticed += correctAnswers + wrongAnswers;
  // No Postgres ⇒ no durable first-attempt claim ⇒ no points (bug G6). The
  // result, streak and study time are still recorded.

  return { ...serializeResult(result), pointsAwarded: 0, points_awarded: 0, alreadyRewarded: false, already_rewarded: false };
}

function listTestResultsFallback(store: AppStore, user: StoredUser, testId: string) {
  return store.testResults
    .filter((result) => result.userId === user.id && result.testId === testId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map(serializeResult);
}

function getSingleResultFallback(store: AppStore, user: StoredUser, resultId: string) {
  const result = store.testResults.find((entry) => entry.id === resultId && entry.userId === user.id);
  if (!result) {
    throw new Error(`Result ${resultId} was not found.`);
  }
  return serializeResult(result);
}

async function buildAnalyticsAttempts(
  store: AppStore,
  userId: string,
  questionIds: string[],
  answersMap: Map<string, StoredUserAnswer>,
  presentationContext: Pick<QuestionPresentationContext, "scope" | "assessmentId">,
  sourceType: AssessmentSourceType,
  /**
   * Per-question scoring overrides. Used by teacher-shared DPPs, where each
   * question is worth the marks the teacher gave it in the source test instead
   * of the flat platform default. A question absent from the map keeps the
   * default policy, so a partial snapshot degrades rather than zero-scores.
   */
  policyOverrides?: Map<string, GraderScoringPolicy> | null,
) {
  const policyFor = (question: StoredQuestion): GraderScoringPolicy =>
    policyOverrides?.get(question.id) ?? scoringPolicyForQuestion(question, sourceType);
  const questionLookup = await buildQuestionLookup(store, questionIds);
  const resolvedQuestionIds = questionIds.filter((questionId) => questionLookup.has(questionId));
  const preparedRows = resolvedQuestionIds.map((questionId) => {
    const question = questionLookup.get(questionId)!;
    const rawAnswer = answersMap.get(questionId) ?? {
      questionId,
      selectedOption: null,
      selectedOptions: null,
      matrixPairs: null,
      answerText: null,
      timeSpent: 0,
      isMarkedForReview: false,
    };
    const { answer } = remapPresentedAnswer(userId, question, rawAnswer, presentationContext);
    return { question, answer };
  });

  let remoteGrades: AssessmentBatchGradeResult[] | null = null;
  try {
    remoteGrades = await gradeAssessmentBatchWithService({
      userId,
      assessmentId: presentationContext.assessmentId,
      assessmentType: sourceType,
      scoringPolicy: DEFAULT_TEST_SCORING_POLICY,
      items: preparedRows.map(({ question, answer }) => ({
        question,
        answer,
        attemptRef: question.id,
        scoringPolicy: policyFor(question),
      })),
    });
  } catch (error) {
    if (error instanceof GraderContractError) {
      throw error;
    }
    remoteGrades = null;
  }
  const remoteGradeMap = new Map((remoteGrades ?? []).map((grade) => [grade.questionId, grade]));

  const gradedAttempts: AnalyticsGradedAttempt[] = [];
  let correctAnswers = 0;
  let wrongAnswers = 0;
  let unattempted = 0;
  let score = 0;
  let totalMarks = 0;
  const userAnswers: StoredUserAnswer[] = [];
  const subjectStats: Record<
    string,
    {
      score: number;
      totalMarks: number;
      correct: number;
      incorrect: number;
      unattempted: number;
      total: number;
      timeCorrect: number;
      timeIncorrect: number;
      timeUnattempted: number;
    }
  > = {};

  for (const { question, answer } of preparedRows) {
    if (!subjectStats[question.subject]) {
      subjectStats[question.subject] = {
        score: 0,
        totalMarks: 0,
        correct: 0,
        incorrect: 0,
        unattempted: 0,
        total: 0,
        timeCorrect: 0,
        timeIncorrect: 0,
        timeUnattempted: 0,
      };
    }

    subjectStats[question.subject].total += 1;
    const answered = hasResponse(answer);
    const grade = remoteGradeMap.get(question.id) ?? gradeAnswer(question, answer, sourceType);
    const isCorrect = grade.isCorrect;
    const policy = policyFor(question);
    // With a teacher mark scheme the policy IS the authority on what the
    // question is worth, so an override must win over whatever max the remote
    // grader assumed from the platform default.
    const maxMarks = policyOverrides?.has(question.id)
      ? policy.correctMarks
      : grade.maxMarks ?? policy.correctMarks;
    // Same reasoning as maxMarks: the remote grader computed its marksAwarded
    // against the platform default, so under a teacher mark scheme it must be
    // recomputed locally from the credit it returned.
    const partialUnits = partialUnitsForQuestion(question);
    // A review hold (unparseable expected value / notation) is never negative,
    // even under a teacher mark scheme.
    const reviewHold = isReviewHold(grade);
    const noPenalty = isNoPenalty(grade);
    const marksAwarded = policyOverrides?.has(question.id)
      ? computeMarksFromCredit({ answered, isCorrect, creditAwarded: grade.creditAwarded, policy, partialUnits, reviewHold, noPenalty })
      : grade.marksAwarded ?? computeMarksFromCredit({
          answered,
          isCorrect,
          creditAwarded: grade.creditAwarded,
          policy,
          partialUnits,
          reviewHold,
          noPenalty,
        });
    const creditAwarded = grade.creditAwarded ?? (isCorrect ? 1 : 0);

    totalMarks += maxMarks;
    score += marksAwarded;
    subjectStats[question.subject].score += marksAwarded;
    subjectStats[question.subject].totalMarks += maxMarks;

    if (isCorrect) {
      correctAnswers += 1;
      subjectStats[question.subject].correct += 1;
      subjectStats[question.subject].timeCorrect += answer.timeSpent;
      question.totalCorrect += 1;
    } else if (answered) {
      wrongAnswers += 1;
      subjectStats[question.subject].incorrect += 1;
      subjectStats[question.subject].timeIncorrect += answer.timeSpent;
    } else {
      unattempted += 1;
      subjectStats[question.subject].unattempted += 1;
      subjectStats[question.subject].timeUnattempted += answer.timeSpent;
    }

    question.frequency += 1;
    question.acceptanceRate = question.frequency > 0 ? (question.totalCorrect / question.frequency) * 100 : 0;

    gradedAttempts.push({
      question_id: question.id,
      subject: question.subject,
      chapter: question.chapter,
      concept: question.concept,
      difficulty: question.difficulty,
      question_type: question.questionType,
      answered,
      is_correct: isCorrect,
      credit_awarded: creditAwarded,
      marks_awarded: marksAwarded,
      max_marks: maxMarks,
      needs_review: Boolean(grade.needsReview ?? grade.info.needsReview ?? grade.info.needs_review),
      grading_source: grade.evaluationSource ?? String(grade.info.evaluationSource ?? grade.info.evaluation_source ?? "local_fallback"),
      scoring_policy: {
        correct_marks: policy.correctMarks,
        incorrect_marks: policy.incorrectMarks,
        unattempted_marks: policy.unattemptedMarks,
        partial_credit_policy: policy.partialCreditPolicy,
        negative_marking_mode: policy.negativeMarkingMode,
      },
      time_spent_seconds: answer.timeSpent,
      reason_codes: Array.isArray(grade.info.reason_codes)
        ? (grade.info.reason_codes as string[])
        : [],
      semantic_band:
        typeof grade.info.semantic_band === "string" ? (grade.info.semantic_band as string) : null,
    });
    userAnswers.push(answer);
  }

  const finalSubjectStats: StoredTestResult["subjectStats"] = {};
  Object.entries(subjectStats).forEach(([subject, stats]) => {
    finalSubjectStats[subject] = {
      score: Number(stats.score.toFixed(3)),
      total_marks: Number(stats.totalMarks.toFixed(3)),
      correct: stats.correct,
      incorrect: stats.incorrect,
      unattempted: stats.unattempted,
      total_qs: stats.total,
      accuracy:
        stats.correct + stats.incorrect > 0
          ? Math.round((stats.correct / (stats.correct + stats.incorrect)) * 100)
          : 0,
      time_spent_correct: stats.timeCorrect,
      time_spent_incorrect: stats.timeIncorrect,
      time_spent_unattempted: stats.timeUnattempted,
      total_time_spent: stats.timeCorrect + stats.timeIncorrect + stats.timeUnattempted,
    };
  });

  return {
    gradedAttempts,
    correctAnswers,
    wrongAnswers,
    unattempted,
    score: Number(score.toFixed(3)),
    totalMarks: Number(totalMarks.toFixed(3)),
    subjectStats: finalSubjectStats,
    userAnswers,
    questionLookup,
    resolvedQuestionIds,
    missingQuestionIds: questionIds.filter((questionId) => !questionLookup.has(questionId)),
    gradeByQuestionId: new Map(
      gradedAttempts.map((attempt) => [
        attempt.question_id,
        {
          isCorrect: attempt.is_correct,
          marksAwarded: attempt.marks_awarded,
          creditAwarded: attempt.credit_awarded,
          needsReview: attempt.needs_review ?? false,
        },
      ]),
    ),
  };
}

function buildMistakesFromAnswers(
  questionLookup: Map<string, StoredQuestion>,
  answers: StoredUserAnswer[],
) {
  return buildReviewEntriesFromAnswers(questionLookup, answers)
    .filter((entry) => entry.status === "incorrect")
    .map(({ status: _status, ...entry }) => entry);
}

function buildReviewEntriesFromAnswers(
  questionLookup: Map<string, StoredQuestion>,
  answers: StoredUserAnswer[],
  gradeByQuestionId?: Map<string, { isCorrect: boolean }>,
): ReviewEntry[] {
  return answers.flatMap((answer) => {
    const question = questionLookup.get(answer.questionId);
    if (!question) {
      return [];
    }
    const grade = gradeByQuestionId?.get(answer.questionId) ?? gradeAnswer(question, answer);
    if (!hasResponse(answer)) {
      return [unattemptedReviewEntry(question)];
    }
    return [
      {
        questionId: question.id,
        concept: question.concept,
        status: grade.isCorrect ? ("correct" as const) : ("incorrect" as const),
        error: grade.isCorrect ? "Well Solved / Confirmed" : "Conceptual / Calculation",
        explanation: question.explanation,
        howToApproach: grade.isCorrect
          ? `Keep reinforcing ${question.concept} with one more ${question.difficulty} level problem to lock in the method.`
          : `Review ${question.concept} and repeat ${question.difficulty} level problems.`,
      },
    ];
  });
}

function buildTopicAccuracyFromAttempts(gradedAttempts: AnalyticsGradedAttempt[]) {
  const topicStats = new Map<string, { correct: number; total: number }>();
  for (const attempt of gradedAttempts) {
    const topic = attempt.concept || attempt.chapter || attempt.subject;
    const current = topicStats.get(topic) ?? { correct: 0, total: 0 };
    current.total += 1;
    if (attempt.is_correct) {
      current.correct += 1;
    }
    topicStats.set(topic, current);
  }

  const strongAreas: TopicAccuracy[] = [];
  const weakAreas: TopicAccuracy[] = [];
  for (const [topic, stats] of topicStats.entries()) {
    const accuracy = stats.total > 0 ? Math.round((stats.correct / stats.total) * 100) : 0;
    const row = { topic, accuracy };
    if (accuracy > 50) {
      strongAreas.push(row);
    } else {
      weakAreas.push(row);
    }
  }

  strongAreas.sort((left, right) => right.accuracy - left.accuracy);
  weakAreas.sort((left, right) => left.accuracy - right.accuracy);
  return { strongAreas, weakAreas };
}

function severityFromAccuracy(accuracy: number): AnalyticsTopicSignal["severity"] {
  if (accuracy < 35) {
    return "high";
  }
  if (accuracy < 60) {
    return "medium";
  }
  return "low";
}

function buildLocalTopicSignals(gradedAttempts: AnalyticsGradedAttempt[]) {
  const grouped = new Map<
    string,
    {
      subject: string;
      chapter: string;
      concept: string;
      correct: number;
      total: number;
      totalTime: number;
    }
  >();

  for (const attempt of gradedAttempts) {
    const topic = attempt.concept || attempt.chapter || attempt.subject;
    const current = grouped.get(topic) ?? {
      subject: attempt.subject,
      chapter: attempt.chapter,
      concept: attempt.concept,
      correct: 0,
      total: 0,
      totalTime: 0,
    };
    current.total += 1;
    current.totalTime += attempt.time_spent_seconds;
    if (attempt.is_correct) {
      current.correct += 1;
    }
    grouped.set(topic, current);
  }

  const weakTopics: AnalyticsTopicSignal[] = [];
  const strongTopics: AnalyticsTopicSignal[] = [];

  for (const [topic, stats] of grouped.entries()) {
    const accuracy = stats.total > 0 ? Math.round((stats.correct / stats.total) * 100) : 0;
    const mastery = Math.max(0, Math.min(1, accuracy / 100));
    const signal: AnalyticsTopicSignal = {
      topic,
      subject: stats.subject,
      chapter: stats.chapter,
      concept: stats.concept,
      accuracy,
      attempts: stats.total,
      average_time_seconds: stats.total > 0 ? Math.round(stats.totalTime / stats.total) : 0,
      bkt_mastery: mastery,
      expected_correctness: mastery,
      severity: severityFromAccuracy(accuracy),
      anomaly: false,
      recommendation_seed:
        accuracy > 50
          ? `Keep reinforcing ${topic} with spaced practice.`
          : `Review ${topic} and retry similar questions.`,
    };

    if (accuracy > 50) {
      strongTopics.push(signal);
    } else {
      weakTopics.push(signal);
    }
  }

  strongTopics.sort((left, right) => right.accuracy - left.accuracy);
  weakTopics.sort((left, right) => left.accuracy - right.accuracy);
  return { weakTopics, strongTopics };
}

function buildPendingAnalyticsContext(summary: string, weakAreas: TopicAccuracy[], strongAreas: TopicAccuracy[]): AnalyticsContextPayload {
  const latestWeakTopics = weakAreas.map((area) => area.topic).slice(0, 6);
  return {
    summary,
    latest_weak_topics: latestWeakTopics,
    latest_strong_topics: strongAreas.map((area) => area.topic).slice(0, 6),
    recommended_revision_topics: latestWeakTopics.slice(0, 4),
    pending_dpp_focus: latestWeakTopics.slice(0, 4),
  };
}

function buildLocalSubmittedTestResult(input: {
  store: AppStore;
  user: StoredUser;
  testId: string;
  title: string;
  questionCount: number;
  payload: TestSubmissionPayload;
  analytics: Awaited<ReturnType<typeof buildAnalyticsAttempts>>;
  isMalpractice: boolean;
  degraded?: boolean;
  degradedReason?: string;
}) {
  const { strongAreas, weakAreas } = buildTopicAccuracyFromAttempts(input.analytics.gradedAttempts);
  const totalMarks = input.analytics.totalMarks || input.questionCount * 4;
  const percentage = totalMarks > 0 ? Math.max(0, Math.round((input.analytics.score / totalMarks) * 100)) : 0;
  const reviewEntries = buildReviewEntriesFromAnswers(
    input.analytics.questionLookup,
    input.analytics.userAnswers,
    input.analytics.gradeByQuestionId,
  );
  const mistakes = reviewEntries
    .filter((entry) => entry.status === "incorrect")
    .map(({ status: _status, ...entry }) => entry);
  const aiSummary =
    input.analytics.correctAnswers > input.questionCount / 2
      ? "Good attempt!"
      : "Needs improvement.";

  const result: StoredTestResult = {
    id: createId("result"),
    userId: input.user.id,
    testId: input.testId,
    score: input.analytics.score,
    percentage,
    correctAnswers: input.analytics.correctAnswers,
    wrongAnswers: input.analytics.wrongAnswers,
    unattempted: input.analytics.unattempted,
    timeTaken: input.payload.timeTaken ?? input.payload.time_taken ?? 0,
    weakAreas,
    strongAreas,
    aiAnalysis: {
      summary:
        weakAreas.length > 0
          ? `${aiSummary} Focus on ${weakAreas.slice(0, 2).map((row) => row.topic).join(", ")}.`
          : aiSummary,
      mistakes,
      reviewEntries,
      recommendations: [
        `Review the ${mistakes.length} answered questions you missed.`,
        "Focus on accuracy before speed.",
        "Repeat one mixed practice set after reviewing the explanations.",
      ],
      dppGenerated: false,
    },
    subjectStats: input.analytics.subjectStats,
    isMalpractice: input.isMalpractice,
    degraded: input.degraded,
    degradedReason: input.degradedReason,
    createdAt: new Date().toISOString(),
    answers: input.analytics.userAnswers,
  };

  input.store.testResults.unshift(result);

  updateUserStreak(input.store, input.user.id);
  updateUserStudyTime(input.user, result.timeTaken);
  const dailyActivity = getOrCreateDailyActivity(input.store, input.user.id);
  dailyActivity.questionsPracticed += input.analytics.correctAnswers + input.analytics.wrongAnswers;
  // Degraded/local path: the attempt was not persisted, so there is no durable
  // first-attempt claim and therefore no points (bug G6).

  return { ...serializeResult(result), pointsAwarded: 0, points_awarded: 0, alreadyRewarded: false, already_rewarded: false };
}

export async function listTests(store: AppStore, user: StoredUser) {
  const seeded = listTestsFallback(store, user);
  try {
    const persisted = await listPersistedCustomTests(user.id);
    const questionLookup = await buildQuestionLookup(
      store,
      persisted.flatMap((test) => test.questionIds),
    );
    const persistedSerialized = persisted.map((test) =>
      serializePersistedCustomTestWithLookup(store, user.id, test, questionLookup),
    );
    const deduped = new Map<
      string,
      Awaited<ReturnType<typeof serializePersistedCustomTest>> | ReturnType<typeof serializeTest>
    >();
    for (const test of [...persistedSerialized, ...seeded]) {
      deduped.set(test.id, test);
    }
    return [...deduped.values()];
  } catch {
    return seeded;
  }
}

export async function listTestPreviews(store: AppStore, user: StoredUser) {
  const scope = await getStudentScope(user.id, user.role);
  // Free students get no tests; premium students get their entitled subjects,
  // narrowed further to their study mode.
  //
  // NOTE this filters only the student's OWN tests. Teacher-assigned tests are
  // merged afterwards by withAssignedTeacherTests and are deliberately exempt
  // from both gates — assigned work must never vanish because of a mode switch.
  const gateList = <T extends { subject?: string }>(tests: T[]): T[] =>
    scope.gate.enforced || scope.enforced
      ? tests.filter((test) => subjectVisibleUnderScope(test.subject, scope))
      : tests;

  const seeded = listTestPreviewsFallback(store, user);
  try {
    const persisted = await listPersistedCustomTests(user.id);
    const questionLookup = await buildQuestionLookup(
      store,
      persisted.flatMap((test) => test.questionIds),
    );
    const persistedSerialized = persisted.map((test) =>
      serializePersistedCustomTestPreview(
        test,
        test.questionIds.filter((questionId) => questionLookup.has(questionId)),
      ),
    );
    const deduped = new Map<
      string,
      ReturnType<typeof serializePersistedCustomTestPreview> | ReturnType<typeof serializeTestPreview>
    >();
    for (const test of [...persistedSerialized, ...seeded]) {
      deduped.set(test.id, test);
    }
    return withAssignedTeacherTests(user.id, gateList([...deduped.values()]));
  } catch {
    return withAssignedTeacherTests(user.id, gateList(seeded));
  }
}

/**
 * Phase 14: merge teacher-assigned tests (3rd source) into the student's test
 * list. Teacher-assigned tests BYPASS the premium gate (enrollment is the
 * entitlement) and WIN the dedupe over any same-id self/custom entry. Additive
 * and best-effort — a failure here never drops the student's own tests.
 */
async function withAssignedTeacherTests(
  userId: string,
  base: Array<{ id: string }>,
): Promise<unknown[]> {
  if (!isFeatureEnabled("teacherConnect")) return base;
  try {
    const assigned = await listAssignedTestPreviewsForStudent(userId);
    if (assigned.length === 0) return base;

    // Fetch real attempt data for all assigned tests in one query.
    const attemptMap = await getAttemptSummaryBulk(userId, assigned.map((a) => a.id));

    const byId = new Map<string, unknown>();
    for (const test of base) byId.set(test.id, test);
    for (const a of assigned) {
      const attempts = attemptMap.get(a.id) ?? { attemptCount: 0, allScores: [] };
      byId.set(a.id, {
        id: a.id,
        title: a.title,
        description: a.description ?? "",
        subject: a.subject,
        chapter: a.chapter ?? undefined,
        difficulty: a.difficulty,
        duration: a.durationMinutes,
        totalQuestions: a.totalQuestions,
        isPremium: false,
        is_premium: false,
        isCustom: false,
        is_custom: false,
        ...buildTestClassificationFields({ title: a.title, description: a.description ?? "", createdByTeacher: true }),
        attempted: attempts.attemptCount > 0,
        attemptCount: attempts.attemptCount,
        attempt_count: attempts.attemptCount,
        allScores: attempts.allScores,
        all_scores: attempts.allScores,
        createdByTeacher: true,
        assignmentId: a.assignmentId,
        workspaceId: a.workspaceId ?? undefined,
        source: "teacher_assigned",
        windowStartsAt: a.windowStartsAt,
        windowEndsAt: a.windowEndsAt,
      });
    }
    return [...byId.values()];
  } catch {
    return base;
  }
}

/** Build a synthetic persisted-custom-test record from a teacher-assigned test so
 * the existing detail/grade machinery can render and grade it. Question ids span
 * all source banks (ogcode + workspace_bag); buildQuestionLookup resolves each. */
function assignedTeacherTestToRecord(
  userId: string,
  assigned: AssignedTestForStudent,
): PersistedCustomTestRecord {
  const questionIds = assigned.orderedQuestionIds;
  return {
    id: assigned.test.id,
    userId,
    title: assigned.test.title,
    description: assigned.test.description ?? "",
    subject: assigned.test.subject,
    chapter: assigned.test.chapter ?? null,
    difficulty: assigned.test.difficulty,
    durationMinutes: assigned.test.durationMinutes,
    questionCount: questionIds.length || assigned.test.totalQuestions,
    questionIds,
    focusTopics: [],
    generationSummary: "",
    recommendedTimePerQuestionSeconds: 120,
    createdAt: assigned.test.createdAt,
    attemptCount: 0,
    averageScore: null,
    allScores: [],
    // The teacher's own mark scheme, carried through so the paper grades on what
    // they set rather than the flat platform default — and, for a generated
    // full-length paper, on the real exam's sectional marking.
    // Plan: V1/FULL_LENGTH_MOCK_TESTS_PLAN.md Phase 7.
    examPreset: fullLengthPresetOf(assigned.test),
    blueprint: fullLengthBlueprintOf(assigned.test),
    questionMarking: assigned.orderedQuestionMarking,
  };
}

/**
 * The blueprint snapshot a GENERATED teacher paper carries in its
 * `selection_policy`, or null for a hand-built test.
 *
 * The `kind` discriminator matters: `selection_policy` is a free-form JSONB that
 * other builders also write into, so it must be positively identified as a
 * full-length blueprint before its shape is trusted.
 */
function fullLengthBlueprintOf(test: { selectionPolicy?: Record<string, unknown> }): Record<string, unknown> | null {
  const policy = test.selectionPolicy;
  if (!policy || policy.kind !== "full_length_mock") return null;
  return policy;
}

function fullLengthPresetOf(test: { selectionPolicy?: Record<string, unknown> }): string | null {
  const policy = fullLengthBlueprintOf(test);
  return typeof policy?.preset === "string" ? policy.preset : null;
}

/** A 403-tagged error: a teacher test exists but the student is not a member. */
function teacherTestForbiddenError(): Error {
  const err = new Error("You are not enrolled in the batch for this test.");
  (err as { status?: number }).status = 403;
  return err;
}

/**
 * Tests are premium: refuse to open a seeded or student-owned test the student
 * is not entitled to — UNLESS they have already submitted an attempt, because
 * their own history must stay readable after a subscription lapses (mirrors
 * the attempted-before carve-out in getPracticeQuestionDetail).
 *
 * Teacher-assigned tests never come through here: batch membership is the
 * entitlement, and `getRoomTestDetail` is likewise untouched.
 */
async function assertTestOpenableUnderScope(
  store: AppStore,
  user: StoredUser,
  test: { id: string; subject: string; examPreset?: string | null; attemptCount?: number },
): Promise<void> {
  const attempted =
    (test.attemptCount ?? 0) > 0 ||
    store.testResults.some((result) => result.userId === user.id && result.testId === test.id);
  if (attempted) return;

  // A full-length mock is all-or-nothing (D2): every subject of its blueprint
  // must be entitled, not just the `subject` column the row was filed under.
  // Owned-but-hidden-by-mode gets the "switch mode?" 403 on both paths.
  const presetSubjects =
    test.examPreset && isExamPresetId(test.examPreset) ? getExamBlueprint(test.examPreset).subjects : null;
  assertTestSubjectsOpenable(await getStudentScope(user.id, user.role), { subject: test.subject, presetSubjects });
}

/**
 * The assignment-window gate for a teacher-assigned test, judged on the DATABASE
 * clock (`assigned.serverNow`). Throws a {@link TestWindowError} — 403
 * `test_not_started` before the window, 409 `test_ended` after it unless the
 * student's unsubmitted sitting (`windowAttempt` — judged by when it STARTED,
 * not by its stored deadline, R4-1) began inside the window and the request is
 * within the submit grace. Returns the phase. Rules: src/lib/assessments/test-window.ts.
 */
function assertTeacherTestWindow(assigned: AssignedTestForStudent): TestWindowPhase {
  const window = { startsAt: assigned.windowStartsAt, endsAt: assigned.windowEndsAt };
  const decision = canContinueTeacherTest({
    window,
    attemptStartedAt: assigned.windowAttempt?.startedAt ?? null,
    now: assigned.serverNow,
  });
  if (!decision.ok) throw new TestWindowError(decision.code, window);
  return decision.phase;
}

/**
 * Serving the paper IS the start of an attempt: record it so a submit that lands
 * just after the window closes can prove it began inside the window, and so the
 * teacher side can see who is mid-test. Best-effort — a failure here must not
 * stop a student from sitting an open test (they simply lose the post-end grace).
 */
async function recordAssignedAttemptStart(userId: string, assigned: AssignedTestForStudent): Promise<void> {
  try {
    await recordTeacherTestAttemptStart({
      testId: assigned.test.id,
      studentId: userId,
      assignmentId: assigned.assignmentId || null,
      workspaceId: assigned.workspaceId,
      batchId: assigned.batchId,
      durationMinutes: assigned.test.durationMinutes,
      windowEndsAt: assigned.windowEndsAt,
      graceSeconds: TEST_WINDOW_SUBMIT_GRACE_SECONDS,
    });
  } catch (error) {
    console.warn("[assessments] could not record teacher-test attempt start", {
      testId: assigned.test.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The per-request window facts the taker needs to cap its timer (R3-1): it
 * stops at min(window end, `attemptEndsAt`). `attemptEndsAt` is the server's
 * own end for this sitting, known once the student has pressed Start
 * ({@link beginTeacherTestSitting}); null before that.
 */
export type TeacherTestSitting = {
  windowStartsAt: string | null;
  windowEndsAt: string | null;
  serverNow: string;
  attemptEndsAt: string | null;
};

function teacherTestSittingOf(assigned: AssignedTestForStudent): TeacherTestSitting {
  return {
    windowStartsAt: assigned.windowStartsAt,
    windowEndsAt: assigned.windowEndsAt,
    serverNow: assigned.serverNow,
    attemptEndsAt: assigned.windowAttempt?.attemptEndsAt ?? null,
  };
}

/**
 * Opens a sitting of a teacher-assigned test, OUTSIDE any render cache: the
 * window gate (throws {@link TestWindowError}) and the attempt-start record must
 * run on every page load, not only when `getTestDetailForRender` misses its
 * cache — a paper cached at 10:59:50 must not be served at 11:05, and a retake
 * served from cache must still record its attempt. Returns the window + DB
 * clock for the taker's timer, or null when `testId` is not a teacher test
 * assigned to this student (seeded, custom, or not theirs).
 */
export async function openTeacherTestSitting(userId: string, testId: string): Promise<TeacherTestSitting | null> {
  if (!isFeatureEnabled("teacherConnect")) return null;
  const assigned = await getAssignedTestForStudent(userId, testId);
  if (!assigned) return null;
  const phase = assertTeacherTestWindow(assigned);
  // Only an OPEN window starts a sitting. In the post-end grace the student is
  // finishing the one they have; a new row there would start after the end and
  // forfeit that sitting's grace.
  if (phase === "open" && !assigned.activeAttempt) await recordAssignedAttemptStart(userId, assigned);
  return teacherTestSittingOf(assigned);
}

/**
 * The student pressed Start on a teacher-assigned test. The attempt row was
 * opened when the paper was served (its deadline counts from page load); Start
 * re-anchors the clock to Start, but no later than load + the reading
 * allowance ({@link beginTeacherTestAttempt}), so a delayed Start can buy at
 * most that allowance and never past the window end. The R4-1 bell-time
 * submit is also protected by the window gate (`windowAttempt`), not only by the
 * deadline. Once per attempt. Opens the attempt first if none is active
 * (the load-time record failed, or Start came long after the load). Returns the
 * sitting with `attemptEndsAt`, the authoritative end the taker caps its timer
 * at, or null when `testId` is not a teacher test assigned to this student.
 */
export async function beginTeacherTestSitting(userId: string, testId: string): Promise<TeacherTestSitting | null> {
  if (!isFeatureEnabled("teacherConnect")) return null;
  const assigned = await getAssignedTestForStudent(userId, testId);
  if (!assigned) return null;
  const phase = assertTeacherTestWindow(assigned);
  const sitting = teacherTestSittingOf(assigned);
  if (phase !== "open") return sitting;

  let attemptId = assigned.activeAttempt?.id ?? null;
  if (!attemptId) {
    const opened = await recordTeacherTestAttemptStart({
      testId: assigned.test.id,
      studentId: userId,
      assignmentId: assigned.assignmentId || null,
      workspaceId: assigned.workspaceId,
      batchId: assigned.batchId,
      durationMinutes: assigned.test.durationMinutes,
      windowEndsAt: assigned.windowEndsAt,
      graceSeconds: TEST_WINDOW_SUBMIT_GRACE_SECONDS,
    });
    attemptId = opened.id;
  }
  const begun = await beginTeacherTestAttempt({
    attemptId,
    durationMinutes: assigned.test.durationMinutes,
    windowEndsAt: assigned.windowEndsAt,
    graceSeconds: TEST_WINDOW_SUBMIT_GRACE_SECONDS,
  });
  return { ...sitting, attemptEndsAt: begun?.attemptEndsAt ?? sitting.attemptEndsAt };
}

export async function getTestDetail(
  store: AppStore,
  user: StoredUser,
  testId: string,
  options: {
    /**
     * The caller is serving the paper for the student to SIT, uncached (the API
     * twin of /tests/[id]), so a teacher-assigned test records the attempt's
     * start and carries its window + DB clock. Context readers (e.g. Origin AI's
     * page context) and the cached render loader leave it off; the /tests/[id]
     * page opens the sitting itself via {@link openTeacherTestSitting}.
     */
    startAttempt?: boolean;
  } = {},
) {
  const seeded = store.tests.find((entry) => entry.id === testId);
  if (seeded) {
    await assertTestOpenableUnderScope(store, user, seeded);
    return serializeTest(store, user.id, seeded);
  }

  const persisted = await getPersistedCustomTest(testId, user.id);
  if (persisted) {
    await assertTestOpenableUnderScope(store, user, persisted);
    return serializePersistedCustomTest(store, user.id, persisted);
  }

  // Phase 14: teacher-assigned test — membership re-verified server-side.
  if (isFeatureEnabled("teacherConnect")) {
    const assigned = await getAssignedTestForStudent(user.id, testId);
    if (assigned) {
      // Window gate BEFORE any question is serialised: an upcoming test must not
      // leak its paper, and an ended one must not open a new attempt.
      const phase = assertTeacherTestWindow(assigned);
      const serialized = await serializePersistedCustomTest(store, user.id, assignedTeacherTestToRecord(user.id, assigned));
      if (!options.startAttempt) return serialized;
      // An uncached sitting (the API twin): record the start and hand the taker
      // the window + DB clock so its timer stops at the window end. Never added
      // on the cached render path — `serverNow` would go stale there. No new
      // attempt in the post-end grace (see openTeacherTestSitting).
      if (phase === "open" && !assigned.activeAttempt) await recordAssignedAttemptStart(user.id, assigned);
      return { ...serialized, ...teacherTestSittingOf(assigned) };
    }
    const teacherTest = await getTeacherTestById(testId);
    if (teacherTest) throw teacherTestForbiddenError();
  }

  throw new Error(`Test ${testId} was not found.`);
}

export async function getRoomTestDetail(store: AppStore, user: StoredUser, testId: string) {
  const seeded = store.tests.find((entry) => entry.id === testId);
  if (seeded) {
    return serializeTest(store, user.id, seeded);
  }

  const persisted = await getPersistedCustomTestById(testId);
  if (persisted) {
    return serializePersistedCustomTest(store, user.id, persisted);
  }

  // Phase 14: a teacher room is backed by an assessment.tests id rather than a
  // persisted custom test. Resolve it over the ogcode bank (same synthetic-record
  // machinery as teacher-assigned tests); room membership is the gate (checked by
  // the room engine), so no assignment lookup here.
  if (isFeatureEnabled("teacherConnect")) {
    const roomTeacherTest = await getTeacherTestForRoom(testId);
    if (roomTeacherTest) {
      return serializePersistedCustomTest(store, user.id, assignedTeacherTestToRecord(user.id, roomTeacherTest));
    }
  }

  throw new Error(`Test ${testId} was not found.`);
}

export async function createCustomTest(
  store: AppStore,
  user: StoredUser,
  payload: CustomTestPayload,
) {
  const generatedId = createId("test");
  // Study Mode + entitlements. Resolved up front so BOTH the analytics-service
  // path and the local fallback build from the same allowed subject set.
  const scope = await getStudentScope(user.id, user.role);
  // Tests are premium: a zero-purchase student is refused before any question
  // is selected — and before the try/catch below, whose catch-all would
  // otherwise route the refusal into the fallback builder.
  if (scope.premiumLocked) throwPremiumRequired(scope);
  // The honest draw set (entitlements ∩ mode), or null when nothing narrows.
  // `scope.subjects` is deliberately NOT used here: it stays populated for a
  // free student so the OG Code sample pool keeps rendering.
  const allowed = allowedSubjectsForPremiumSurface(scope);
  try {
    // No difficulty sent (app builds before 20026) means every level, like the website's "all".
    const difficultyValue = (payload.difficulty ?? "all").toLowerCase();
    const difficulty = difficultyValue === "all" ? null : normalizeDifficulty(difficultyValue);
    // These two reads are independent — run them concurrently instead of serially.
    const [recentWeakTopics, attemptedQuestionIds] = await Promise.all([
      getRecentWeakTopicsForUser(user.id),
      getAttemptedQuestionIdsForUser(user.id),
    ]);
    const durationOverride = payload.duration_minutes != null ? Math.trunc(Number(payload.duration_minutes)) : null;

    // Normalize every multi-select dimension (plural arrays, legacy singles).
    const requestedSubjects = (payload.subjects?.length
      ? payload.subjects
      : (payload.subject && payload.subject !== "mixed" && payload.subject !== "all" ? [payload.subject] : []))
      .map((s) => String(s ?? "").trim().toLowerCase())
      .filter(Boolean);
    // Clamp the request to the entitled set. An explicit pick that survives
    // nothing is a user-visible error rather than a silently-widened "mixed" test.
    const subjects = allowed != null
      ? (clampSubjectsTo(requestedSubjects, allowed) ?? [])
      : requestedSubjects;
    if (allowed != null && requestedSubjects.length > 0 && subjects.length === 0) {
      const err = new Error("Those subjects aren't part of your subscription or current study mode.");
      (err as { status?: number }).status = 400;
      throw err;
    }
    const chapters = (payload.chapters?.length ? payload.chapters : (payload.chapter ? [payload.chapter] : []))
      .map((c) => String(c ?? "").trim())
      .filter(Boolean);
    const classes = (payload.class_levels?.length ? payload.class_levels : (payload.class_level != null ? [payload.class_level] : []))
      .map((c) => Math.trunc(Number(c)))
      .filter((c) => Number.isFinite(c) && c > 0);
    const exams = (payload.exams?.length ? payload.exams : (payload.exam ? [payload.exam] : []))
      .map((e) => String(e ?? "").trim())
      .filter(Boolean);

    // Subject-wise question load: a per-subject count map cannot be expressed to
    // the analytics service (single count, capped at 50), so it always takes the
    // local bank path. Validate the map against scope up front so an explicit
    // pick that survives nothing is the same user-visible 400 as the single case.
    const requestedSubjectCounts = clampSubjectCounts(payload.subject_question_counts ?? null);
    if (Object.keys(requestedSubjectCounts).length > 0) {
      if (allowed != null) {
        const survivors = clampSubjectsTo(Object.keys(requestedSubjectCounts), allowed) ?? [];
        if (survivors.length === 0) {
          const err = new Error("Those subjects aren't part of your subscription or current study mode.");
          (err as { status?: number }).status = 400;
          throw err;
        }
      }
      return createCustomTestFallback(store, user, payload);
    }

    // The analytics service takes a single value per dimension. When any
    // dimension has more than one selection, use the local bank path
    // (createCustomTestFallback), which union-matches all of them (= ANY(...)).
    if (subjects.length > 1 || chapters.length > 1 || classes.length > 1 || exams.length > 1) {
      return createCustomTestFallback(store, user, payload);
    }

    // A scoped "mixed" test cannot be expressed to the service, whose subject
    // parameter is a single value — sending "mixed" would let it draw from every
    // subject, so a JEE-mode mixed test could contain Biology. The local path
    // union-matches the allowed set instead.
    if (subjects.length === 0 && allowed != null && allowed.length < ALL_SUBJECTS.length) {
      return createCustomTestFallback(store, user, payload);
    }

    const serviceResponse = await generateCustomTestWithService({
      user_id: user.id,
      subject: subjects[0] ?? "mixed",
      difficulty,
      chapter: chapters[0] ?? null,
      class_level: classes[0] ?? null,
      exam: exams[0] ?? null,
      question_count: Math.max(1, Math.min(50, Number(payload.question_count ?? 10))),
      duration_minutes: durationOverride && durationOverride > 0 ? durationOverride : null,
      recent_weak_topics: recentWeakTopics,
      attempted_question_ids: attemptedQuestionIds,
    });

    if (!serviceResponse) {
      recordAnalyticsFallback({
        scope: "createCustomTest",
        userId: user.id,
        assessmentId: generatedId,
        err: new Error("Analytics service is not configured."),
      });
      return createCustomTestFallback(store, user, payload);
    }

    // Never trust the service's question set. It may top up across subjects, and
    // anything it returns is about to be persisted as this student's test — so
    // verify every id against the scope before writing. If the check itself
    // fails (catalog unreachable) we fall back rather than persist unverified.
    if (allowed != null && serviceResponse.question_ids.length) {
      let verifiedIds: string[];
      try {
        const map = await getOgcodeCatalogQuestionMap(serviceResponse.question_ids);
        verifiedIds = serviceResponse.question_ids.filter((id) => {
          const question = map.get(id);
          // Unknown ids stay — they are local-fixture questions the catalog does
          // not hold, and dropping them would empty dev/test builds.
          return !question || subjectVisibleUnderScope(question.subject, scope);
        });
      } catch {
        return createCustomTestFallback(store, user, payload);
      }
      if (verifiedIds.length !== serviceResponse.question_ids.length) {
        metric("origin.study_mode.service_questions_filtered", {
          removed: String(serviceResponse.question_ids.length - verifiedIds.length),
        });
        if (verifiedIds.length === 0) {
          return createCustomTestFallback(store, user, payload);
        }
        serviceResponse.question_ids = verifiedIds;
      }
    }

    await persistGeneratedCustomTest({
      id: generatedId,
      userId: user.id,
      subject: serviceResponse.subject,
      chapter: serviceResponse.chapter ?? null,
      difficulty: serviceResponse.difficulty,
      title: serviceResponse.title,
      description: serviceResponse.description,
      questionIds: serviceResponse.question_ids,
      durationMinutes: serviceResponse.duration_minutes,
      focusTopics: serviceResponse.focus_topics,
      generationSummary: serviceResponse.generation_summary,
      recommendedTimePerQuestionSeconds: serviceResponse.recommended_time_per_question_seconds,
    });

    const latest = await getPersistedCustomTest(generatedId, user.id);
    if (!latest) {
      return createCustomTestFallback(store, user, payload);
    }
    return serializePersistedCustomTest(store, user.id, latest);
  } catch (err) {
    recordAnalyticsFallback({
      scope: "createCustomTest",
      userId: user.id,
      assessmentId: generatedId,
      err,
    });
    return createCustomTestFallback(store, user, payload);
  }
}

export type OgcodeAutoSelection = {
  questionIds: string[];
  subject: string;
  chapter: string | null;
  difficulty: string;
  durationMinutes: number;
};

/**
 * Selects OG-code questions matching the given filters — same primary
 * (analytics-service) + fallback (in-process) path as createCustomTest, minus
 * persisting a legacy StoredTest. Used by the room "auto-build" flow, which
 * creates its own assessment.tests row from the returned question ids instead.
 * No weak-topic personalisation: this builds a test for a whole room, not one
 * student's practice history, so recent_weak_topics/attempted_question_ids are
 * intentionally empty. Caller supplies `store` via withStoreAsyncScoped, same
 * as every other store-reading function in this module.
 */
export async function generateOgcodeSelectionForWorkspace(
  store: AppStore,
  actorUserId: string,
  payload: CustomTestPayload,
): Promise<OgcodeAutoSelection> {
  const subject = (payload.subject ?? "mixed").toLowerCase();
  const difficultyValue = (payload.difficulty ?? "medium").toLowerCase();
  const difficulty = difficultyValue === "all" ? null : normalizeDifficulty(difficultyValue);
  const classLevel = payload.class_level != null ? Math.trunc(Number(payload.class_level)) : null;
  const durationOverride = payload.duration_minutes != null ? Math.trunc(Number(payload.duration_minutes)) : null;

  // Subject-wise load can't be expressed to the analytics service (single count,
  // capped at 50) — go straight to the local per-subject selection. No scope
  // filter: the room builder runs as the teacher, who is treated as entitled to
  // every subject (authz is the workspace membership check on the route).
  const hasPerSubjectCounts = Object.keys(clampSubjectCounts(payload.subject_question_counts ?? null)).length > 0;

  if (!hasPerSubjectCounts) {
    try {
      const serviceResponse = await generateCustomTestWithService({
        user_id: actorUserId,
        subject: subject === "all" ? "mixed" : subject,
        difficulty,
        chapter: payload.chapter?.trim() || null,
        class_level: classLevel && classLevel > 0 ? classLevel : null,
        exam: payload.exam?.trim() || null,
        question_count: Math.max(1, Math.min(50, Number(payload.question_count ?? 10))),
        duration_minutes: durationOverride && durationOverride > 0 ? durationOverride : null,
        recent_weak_topics: [],
        attempted_question_ids: [],
      });
      if (serviceResponse) {
        return {
          questionIds: serviceResponse.question_ids,
          subject: serviceResponse.subject,
          chapter: serviceResponse.chapter ?? null,
          difficulty: serviceResponse.difficulty,
          durationMinutes: serviceResponse.duration_minutes,
        };
      }
    } catch (err) {
      recordAnalyticsFallback({
        scope: "generateOgcodeSelection",
        userId: actorUserId,
        assessmentId: null,
        err,
      });
    }
  }

  const { selected, subject: fallbackSubject, chapter, difficulty: fallbackDifficulty, durationMinutes } =
    await selectCustomTestQuestions(payload);
  if (!selected.length) {
    throw new Error("No questions matched that configuration.");
  }
  return {
    questionIds: selected.map((question) => question.id),
    subject: fallbackSubject,
    chapter,
    difficulty: fallbackDifficulty,
    durationMinutes,
  };
}

export async function submitTest(
  store: AppStore,
  user: StoredUser,
  testId: string,
  payload: TestSubmissionPayload,
  options: {
    allowRoomParticipant?: boolean;
    sourceType?: AssessmentSourceType;
    roomId?: string | null;
    // Phase 14: present for teacher-room submissions — the room's cohort, used to
    // tag analytics.test_results so Phase-2E cohort population fires. The room
    // engine has already verified membership, so no assignment gate is applied.
    roomCohort?: { workspaceId: string | null; batchId: string | null } | null;
  } = {},
) {
  const seededTest = store.tests.find((entry) => entry.id === testId);
  let persistedTest = seededTest
    ? null
    : (await getPersistedCustomTest(testId, user.id)) ??
      (options.allowRoomParticipant ? await getPersistedCustomTestById(testId) : null);

  // Phase 14: teacher-assigned test — membership re-verified server-side, then
  // routed through the same persisted path with cohort tags carried to analytics.
  let teacherCohort: { workspaceId: string | null; batchId: string | null; assignmentId: string | null } | null = null;
  // The in-progress assessment.test_attempts row this submit closes (assigned tests only).
  let teacherAttemptId: string | null = null;

  // Phase 14 (rooms): a teacher_room submission resolves the assessment.tests id
  // backing the room (no assignment — room membership is the entitlement) and tags
  // the result with the ROOM's cohort. Runs before the assignment branch so a room
  // test isn't mistaken for an unassigned test and 403'd.
  if (!seededTest && !persistedTest && options.allowRoomParticipant && options.roomCohort && isFeatureEnabled("teacherConnect")) {
    const roomTeacherTest = await getTeacherTestForRoom(testId);
    if (roomTeacherTest) {
      persistedTest = assignedTeacherTestToRecord(user.id, roomTeacherTest);
      teacherCohort = {
        workspaceId: options.roomCohort.workspaceId,
        batchId: options.roomCohort.batchId,
        assignmentId: null,
      };
    }
  }

  if (!seededTest && !persistedTest && isFeatureEnabled("teacherConnect")) {
    const assigned = await getAssignedTestForStudent(user.id, testId);
    if (assigned) {
      // Window gate: no submit before the window, none after it except the
      // grace for an attempt that began inside it (src/lib/assessments/test-window.ts).
      assertTeacherTestWindow(assigned);
      teacherAttemptId = assigned.windowAttempt?.id ?? null;
      persistedTest = assignedTeacherTestToRecord(user.id, assigned);
      teacherCohort = {
        workspaceId: assigned.workspaceId,
        batchId: assigned.batchId,
        assignmentId: assigned.assignmentId,
      };
    } else {
      const teacherTest = await getTeacherTestById(testId);
      if (teacherTest) throw teacherTestForbiddenError();
    }
  }

  if (!seededTest && !persistedTest) {
    throw new Error(`Test ${testId} was not found.`);
  }

  const submittedAnswers = payload.answers ?? [];
  const answersMap = new Map<string, StoredUserAnswer>();
  submittedAnswers.forEach((rawAnswer) => {
    const normalized = normalizeAnswer(rawAnswer);
    if (normalized.questionId) {
      answersMap.set(normalized.questionId, normalized);
    }
  });

  const title = seededTest ? seededTest.title : persistedTest!.title;
  const subject = seededTest ? seededTest.subject : persistedTest!.subject;
  const chapter = seededTest ? seededTest.chapter ?? null : persistedTest!.chapter ?? null;
  const difficulty = seededTest ? seededTest.difficulty : normalizeDifficulty(persistedTest!.difficulty);
  const questionIds = seededTest ? seededTest.questionIds : persistedTest!.questionIds;
  const declaredTotalQuestions = seededTest ? seededTest.totalQuestions : persistedTest!.questionCount;
  const sourceType =
    options.sourceType ??
    (options.allowRoomParticipant
      ? "room_test"
      : seededTest?.createdBy
        ? "custom_test"
        : seededTest
          ? "test"
          : "custom_test");

  const isMalpractice = payload.isMalpractice || payload.is_malpractice || false;
  // Full-length mock: each question is worth what its blueprint SECTION says,
  // not the flat platform default — a JEE Advanced paper is +3/−1, +4/−2 with
  // partial credit, and +4/0 in three different sections of the same test. The
  // scheme was persisted with the paper, so it is replayed here rather than
  // re-derived from a blueprint that may have moved on since.
  // Plan: V1/FULL_LENGTH_MOCK_TESTS_PLAN.md D4.
  const examPolicyOverrides = persistedTest ? policyOverridesFromPersistedTest(persistedTest) : null;
  const analytics = await buildAnalyticsAttempts(
    store,
    user.id,
    questionIds,
    answersMap,
    {
      scope: seededTest?.createdBy ? "custom-test" : seededTest ? "test" : "custom-test",
      assessmentId: testId,
    },
    sourceType,
    examPolicyOverrides,
  );
  const resolution = validateResolvedAssessmentQuestions({
    declaredTotalQuestions,
    questionIds,
    resolvedQuestionIds: analytics.resolvedQuestionIds,
  });
  const questionCount = resolution.resolvedTotalQuestions;
  const totalMarks = analytics.totalMarks;
  const percentage = totalMarks > 0 ? Math.max(0, Math.round((analytics.score / totalMarks) * 100)) : 0;
  const reviewEntries = buildReviewEntriesFromAnswers(
    analytics.questionLookup,
    analytics.userAnswers,
    analytics.gradeByQuestionId,
  );
  const mistakes = reviewEntries
    .filter((entry) => entry.status === "incorrect")
    .map(({ status: _status, ...entry }) => entry);

  const aiSummary =
    analytics.correctAnswers > questionCount / 2
      ? "Good attempt!"
      : "Needs improvement.";
  // G7: never trust the client's timeTaken — time from the server-recorded
  // start (POST tests/:id/start); old clients get their value clamped to
  // [0, duration]. Room submissions carry the room engine's own clock.
  const timing = await resolveAttemptTimeTaken({
    userId: user.id,
    kind: "test",
    assessmentId: testId,
    durationSeconds: minutesToSeconds(seededTest ? seededTest.duration : persistedTest!.durationMinutes),
    clientSeconds: payload.timeTaken ?? payload.time_taken,
    skipStartLookup: Boolean(options.allowRoomParticipant),
  });
  const timeTakenSeconds = timing.seconds;
  const { strongAreas, weakAreas } = buildTopicAccuracyFromAttempts(analytics.gradedAttempts);
  const { weakTopics, strongTopics } = buildLocalTopicSignals(analytics.gradedAttempts);
  const localSummaryBase =
    weakAreas.length > 0
      ? `${aiSummary} Detailed analytics are being prepared. Focus first on ${weakAreas
          .slice(0, 2)
          .map((row) => row.topic)
          .join(", ")}.`
      : `${aiSummary} Detailed analytics are being prepared.`;
  const localSummary = resolution.degraded && resolution.degradedReason
    ? `${localSummaryBase} ${resolution.degradedReason}.`
    : localSummaryBase;
  const localRecommendations = [
    `Review the ${mistakes.length} answered questions you missed.`,
    "Focus on accuracy before speed.",
    "Detailed weak-topic DPPs will appear when analysis is ready.",
  ];
  const persistInput: PersistTestAnalysisInput = {
    userId: user.id,
    testId,
    title,
    subject,
    chapter,
    difficulty,
    questionCount,
    timeTakenSeconds,
    score: analytics.score,
    percentage,
    correctAnswers: analytics.correctAnswers,
    wrongAnswers: analytics.wrongAnswers,
    unattempted: analytics.unattempted,
    totalMarks,
    subjectStats: analytics.subjectStats,
    answers: analytics.userAnswers,
    weakAreas,
    strongAreas,
    aiAnalysis: {
      summary: localSummary,
      mistakes,
      reviewEntries,
      recommendations: localRecommendations,
      dppGenerated: false,
      degraded: resolution.degraded,
      degradedReason: resolution.degradedReason,
      degraded_reason: resolution.degradedReason,
      time_taken_source: timing.source,
    },
    recommendations: localRecommendations,
    analyticsContext: buildPendingAnalyticsContext(localSummary, weakAreas, strongAreas),
    weakTopics,
    strongTopics,
    dppPlans: [],
    isMalpractice,
    degraded: resolution.degraded,
    degradedReason: resolution.degradedReason,
    analysisStatus: "pending",
    analysisError: null,
    // Phase 14: cohort tags for teacher-assigned submissions (null for self tests).
    workspaceId: teacherCohort?.workspaceId ?? null,
    batchId: teacherCohort?.batchId ?? null,
    assignmentId: teacherCohort?.assignmentId ?? null,
  };
  const analysisRequest: AnalyticsTestAnalysisRequest = {
    user_id: user.id,
    test_id: testId,
    title,
    subject,
    chapter,
    // See analytics-client.ts: proxy for the test's exam shape when none was
    // explicitly tagged at creation time.
    exam: user.studyMode ?? null,
    difficulty,
    question_count: questionCount,
    time_taken_seconds: timeTakenSeconds,
    graded_attempts: analytics.gradedAttempts,
    source_type: sourceType,
    room_id: options.roomId ?? null,
    scoring_policy: {
      correct_marks: DEFAULT_TEST_SCORING_POLICY.correctMarks,
      incorrect_marks: DEFAULT_TEST_SCORING_POLICY.incorrectMarks,
      unattempted_marks: DEFAULT_TEST_SCORING_POLICY.unattemptedMarks,
      partial_credit_policy: DEFAULT_TEST_SCORING_POLICY.partialCreditPolicy,
      negative_marking_mode: DEFAULT_TEST_SCORING_POLICY.negativeMarkingMode,
    },
    is_malpractice: isMalpractice,
  };

  if (teacherAttemptId) {
    // Best-effort: the result itself lives in analytics.test_results; this only
    // closes the sitting so it stops counting as in progress.
    await markTeacherTestAttemptSubmitted({
      attemptId: teacherAttemptId,
      score: analytics.score,
      totalMarks,
      percentage,
      timeTakenSeconds,
    }).catch((error: unknown) => {
      console.warn("[assessments] could not close teacher-test attempt", {
        testId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  try {
    let persistedResult = await persistTestAnalysisResult(persistInput);
    await consumeAttemptStartQuietly(timing.startId, persistedResult.id);

    try {
      const jobId = await enqueueAnalysisJob({
        id: `analysis_${persistedResult.id}`,
        userId: user.id,
        kind: "test",
        payload: {
          resultId: persistedResult.id,
          persistInput: {
            ...persistInput,
            id: persistedResult.id,
          },
          request: analysisRequest,
        },
      });
      // Analyse right after the response, so the result screen finds it done
      // (or under way) instead of draining it on its own GET.
      kickAnalysisJobAfterResponse(jobId);
    } catch (enqueueError) {
      const fallback = recordAnalyticsFallback({
        scope: "submitTest",
        userId: user.id,
        assessmentId: testId,
        err: enqueueError,
      });
      persistedResult = await persistTestAnalysisResult({
        ...persistInput,
        id: persistedResult.id,
        analysisStatus: "failed",
        analysisError: `${ANALYTICS_DEGRADED_REASON} (${fallback.reason})`,
      });
    }

    updateUserStreak(store, user.id);
    updateUserStudyTime(user, timeTakenSeconds);
    const dailyActivity = getOrCreateDailyActivity(store, user.id);
    dailyActivity.questionsPracticed += analytics.correctAnswers + analytics.wrongAnswers;
    // Points only on the FIRST completed attempt per (user, test) — bug G6.
    // The claim row is the cross-instance guard; a lost claim means no points,
    // never a duplicate award. Later attempts still keep result/streak/time.
    // A teacher-assigned test scores on the teacher's own marks; those are
    // never paid out 1:1 as platform points (see teacherTestPlatformPoints).
    const platformPoints = teacherCohort
      ? teacherTestPlatformPoints(analytics.score, analytics.totalMarks, questionCount)
      : analytics.score;
    let pointsAwarded = 0;
    let alreadyRewarded = false;
    if (platformPoints > 0) {
      const claim = await claimPointAward(
        user.id,
        assessmentAwardKey("test", testId),
        platformPoints,
        persistedResult.id,
      );
      if (claim) {
        awardPoints(store, user.id, platformPoints, "practice", `Completed test: ${title}`, persistedResult.id);
        pointsAwarded = platformPoints;
      } else {
        alreadyRewarded = true;
      }
    }

    return {
      ...serializePersistedResult(persistedResult),
      pointsAwarded,
      points_awarded: pointsAwarded,
      alreadyRewarded,
      already_rewarded: alreadyRewarded,
    };
  } catch (err) {
    recordAnalyticsFallback({
      scope: "submitTest",
      userId: user.id,
      assessmentId: testId,
      err,
    });
    return buildLocalSubmittedTestResult({
      store,
      user,
      testId,
      title,
      questionCount,
      payload: { ...payload, timeTaken: timeTakenSeconds, time_taken: timeTakenSeconds },
      analytics,
      isMalpractice,
      degraded: true,
      degradedReason: ANALYTICS_DEGRADED_REASON,
    });
  }
}

export async function listTestResults(store: AppStore, user: StoredUser, testId: string) {
  try {
    const persisted = await listPersistedTestResults(user.id, testId);
    if (persisted.length > 0) {
      return persisted.map(serializePersistedResult);
    }
  } catch {
    // fall through
  }
  return listTestResultsFallback(store, user, testId);
}

export async function getSingleResult(store: AppStore, user: StoredUser, resultId: string) {
  try {
    let persisted = await getPersistedResultById(user.id, resultId);
    if (persisted?.analysisStatus === "pending") {
      // Only this result's own job (submitTest enqueues it as analysis_<id>).
      await settleAnalysisJobWithTimeout(`analysis_${persisted.id}`);
      persisted = (await getPersistedResultById(user.id, resultId)) ?? persisted;
    }
    if (persisted) {
      return serializePersistedResult(persisted);
    }
  } catch {
    // fall through
  }
  return getSingleResultFallback(store, user, resultId);
}

export async function getSingleResultAnalysis(store: AppStore, user: StoredUser, resultId: string) {
  return getSingleResult(store, user, resultId);
}

export async function listGeneratedDpps(store: AppStore, user: StoredUser) {
  if (!isOgcodePostgresConfigured()) {
    return [];
  }
  // The caller's own pending analysis only (it may add DPP plans to this
  // list); another student's queued job never holds up this read.
  await drainOneAnalysisJobWithTimeout(undefined, { userId: user.id });
  // Teacher test → batch DPP: reconcile the student's materialized teacher DPPs
  // with what they are eligible for right now, before reading the list. Never
  // throws — a failure here leaves the student's own DPPs untouched.
  await syncTeacherDppsForStudent(user.id);
  const plans = await listPendingDppPlans(user.id);
  if (plans.length === 0) {
    return [];
  }

  // Multi-tenancy: a DPP that drew on a workspace's Question Bag (workspace_id
  // set) is only visible to a student with an active/unassigned enrollment in
  // that workspace — one teacher's bag never leaks to another teacher's student.
  let visiblePlans = plans;
  if (plans.some((plan) => plan.workspaceId)) {
    const enrollments = await listStudentInstituteEnrollments(user.id);
    const allowedWorkspaceIds = new Set(
      enrollments
        .filter((e) => e.status === "active" || e.status === "unassigned")
        .map((e) => e.workspaceId),
    );
    visiblePlans = plans.filter(
      (plan) => !plan.workspaceId || allowedWorkspaceIds.has(plan.workspaceId),
    );
  }
  // Flag off = teacher DPPs go dark, but nothing is deleted, so flipping the
  // flag back on restores every live share exactly as it was.
  if (!isFeatureEnabled("teacherDppShare")) {
    visiblePlans = visiblePlans.filter((plan) => plan.origin !== "teacher");
  }
  if (visiblePlans.length === 0) {
    return [];
  }

  const [latestAttemptMap, questionLookup, questionResultsByPlan] = await Promise.all([
    listLatestDppAttemptsForPlans(
      user.id,
      visiblePlans.map((plan) => plan.id),
    ),
    buildQuestionLookup(
      store,
      visiblePlans.flatMap((plan) => plan.questionIds),
    ),
    // Per-question progress so a DPP card can show how far in the student is.
    // Best-effort: a failure here must not cost them the DPP list itself.
    listDppQuestionResultsForPlans(
      user.id,
      visiblePlans.map((plan) => plan.id),
    ).catch(() => new Map<string, DppQuestionResultRecord[]>()),
  ]);

  const serialized = visiblePlans
    .map((plan) =>
      serializePersistedDppPlanWithLookup(
        store,
        user.id,
        plan,
        latestAttemptMap.get(plan.id) ?? null,
        questionLookup,
        questionResultsByPlan.get(plan.id) ?? [],
      ),
    )
    // A teacher DPP whose source questions were all deleted from the Question
    // Bag would render as an empty paper — drop it rather than show a dead card.
    .filter((dpp) => dpp.origin !== "teacher" || dpp.questions.length > 0)
    // Teacher DPPs lead: they are dated work from the student's own institute.
    .sort((a, b) => Number(b.origin === "teacher") - Number(a.origin === "teacher"));

  // Free students get no DPPs; premium students get their entitled subjects.
  // Study Mode narrows that further, but only as a FLAG — a generated DPP is
  // work already created for this student, so it is marked `outOfMode` for the
  // UI to badge/collapse rather than removed (plan §3.3, §6.6). The premium gate
  // still hard-filters, exactly as before.
  //
  // Teacher-shared DPPs are exempt from the premium gate (plan decision D3):
  // like a teacher-assigned TEST, batch membership + live enrollment IS the
  // entitlement — the teacher picked these students. Study Mode still applies
  // as a flag below, same as for auto DPPs.
  const scope = await getStudentScope(user.id, user.role);
  const gate = scope.gate;
  const entitled = gate.enforced
    ? serialized.filter(
        (dpp) => dpp.origin === "teacher" || subjectVisibleUnderGate(dpp.subject, gate),
      )
    : serialized;
  if (!scope.enforced) return entitled;
  return entitled.map((dpp) => ({
    ...dpp,
    outOfMode: !subjectVisibleUnderMode(dpp.subject, scope),
  }));
}

/**
 * Teacher test → batch DPP: re-verify a teacher-shared DPP is still reachable by
 * this student before serving, grading or accepting it. The list read filters on
 * expiry, but a student can hold a plan id from a stale tab long after they left
 * the batch — so batch membership, enrollment, revocation and expiry are all
 * re-checked server-side on every one of these paths. No-op for auto DPPs.
 */
async function assertTeacherDppStillAccessible(
  plan: PersistedDppPlanRecord,
  user: StoredUser,
): Promise<void> {
  if (plan.origin !== "teacher") return;
  if (!(await canStudentUseTeacherDpp(plan.teacherShareId, user.id))) {
    throwEntitlementForbidden(
      "This practice set is no longer available — it has ended, or you are no longer in the batch it was shared with.",
    );
  }
}

/**
 * Per-question scoring overrides for a teacher-shared DPP, or null for an auto
 * DPP / a share taken before scoring existed. Shared by the per-question check
 * and the full submit so both paths score a question identically — the check is
 * the ONLY path most students ever take, so a divergence here would mean the
 * teacher's board disagreed with what the student was shown.
 *
 * Best-effort: a snapshot lookup failure degrades to the default policy rather
 * than blocking the student.
 */
async function teacherDppScoringOverridesFor(
  plan: PersistedDppPlanRecord,
  dppId: string,
): Promise<Map<string, GraderScoringPolicy> | null> {
  if (plan.origin !== "teacher" || !plan.teacherShareId) return null;
  try {
    const snapshot = await getTeacherDppScoringSnapshot(plan.teacherShareId);
    if (!snapshot) return null;
    return buildTeacherDppScoringOverrides(snapshot.questionIds, snapshot.questionMarks);
  } catch (error) {
    console.error("[teacher-dpp] scoring snapshot lookup failed", {
      dppId,
      shareId: plan.teacherShareId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function getGeneratedDppDetail(store: AppStore, user: StoredUser, dppId: string) {
  if (!isOgcodePostgresConfigured()) {
    throw new Error("DPP analytics database is not configured.");
  }
  await drainOneAnalysisJobWithTimeout(undefined, { userId: user.id });
  const plan = await getDppPlanDetail(user.id, dppId);
  if (!plan) {
    throw new Error(`DPP ${dppId} was not found.`);
  }
  // Tenancy: bag-sourced DPPs are gated to students still enrolled in the
  // issuing workspace.
  if (plan.workspaceId && !(await studentHasActiveEnrollment(plan.workspaceId, user.id))) {
    throwEntitlementForbidden("This DPP is only available to students enrolled with the issuing institute.");
  }
  await assertTeacherDppStillAccessible(plan, user);
  const gate = await getStudentGate(user.id, user.role);
  // Teacher-shared DPPs are exempt from the premium subject gate — batch
  // membership is the entitlement (plan decision D3).
  if (plan.origin !== "teacher" && gate.enforced && !subjectVisibleUnderGate(plan.subject, gate)) {
    throwEntitlementForbidden("This DPP requires a subscription to its subject.");
  }
  const latestAttempt = await getLatestDppAttemptForPlan(user.id, dppId);
  return serializePersistedDppPlan(store, user.id, plan, latestAttempt);
}

export async function checkGeneratedDppQuestion(
  store: AppStore,
  user: StoredUser,
  dppId: string,
  payload: DppQuestionCheckPayload,
) {
  if (!isOgcodePostgresConfigured()) {
    throw new Error("DPP analytics database is not configured.");
  }

  const questionId = String(payload.questionId ?? payload.question_id ?? "").trim();
  if (!questionId) {
    throw new Error("question_id is required.");
  }

  const plan = await getDppPlanDetail(user.id, dppId);
  if (!plan) {
    throw new Error(`DPP ${dppId} was not found.`);
  }
  await assertTeacherDppStillAccessible(plan, user);
  if (!plan.questionIds.includes(questionId)) {
    throw new Error(`Question ${questionId} is not part of DPP ${dppId}.`);
  }

  const questionLookup = await buildQuestionLookup(store, [questionId]);
  const question = questionLookup.get(questionId);
  if (!question) {
    throw new Error(`Question ${questionId} was not found.`);
  }

  const rawAnswer = normalizeAnswer(payload);
  rawAnswer.questionId = question.id;
  const prepared = remapPresentedAnswer(user.id, question, rawAnswer, {
    scope: "dpp",
    assessmentId: dppId,
  });
  // Teacher-shared DPP: this question is worth what the teacher gave it in the
  // source test, on the per-question check exactly as on a full submit.
  const checkOverrides = await teacherDppScoringOverridesFor(plan, dppId);
  const policy =
    checkOverrides?.get(question.id) ?? scoringPolicyForQuestion(question, "dpp");

  const remoteGrades = await gradeAssessmentBatchWithService({
    userId: user.id,
    assessmentId: dppId,
    assessmentType: "dpp",
    scoringPolicy: DEFAULT_TEST_SCORING_POLICY,
    items: [
      {
        question,
        answer: prepared.answer,
        attemptRef: question.id,
        scoringPolicy: policy,
      },
    ],
  });
  const grade = remoteGrades?.[0] ?? gradeAnswer(question, prepared.answer, "dpp");
  const info = toPresentedGradeInfo(question, grade.info, prepared.displayOrder);

  const answered = hasResponse(prepared.answer);
  const overridden = Boolean(checkOverrides?.has(question.id));
  const maxMarks = overridden ? policy.correctMarks : grade.maxMarks ?? policy.correctMarks;
  const marksAwarded =
    overridden || grade.marksAwarded === undefined || grade.marksAwarded === null
      ? computeMarksFromCredit({
          answered,
          isCorrect: grade.isCorrect,
          creditAwarded: grade.creditAwarded,
          policy,
          partialUnits: partialUnitsForQuestion(question),
          reviewHold: isReviewHold(grade),
          noPenalty: isNoPenalty(grade),
        })
      : grade.marksAwarded;

  // What is already on the record for this DPP. Read BEFORE the write, because
  // whether this question is already graded decides both of the questions below.
  const existingRows = await listDppQuestionResultsForPlans(user.id, [dppId])
    .then((byPlan) => byPlan.get(dppId) ?? [])
    .catch(() => null);
  const alreadyGraded = existingRows?.some((row) => row.questionId === question.id) ?? false;

  /**
   * A retry writes NOTHING — not even through `ON CONFLICT DO NOTHING`. Relying
   * on the conflict clause would mean that if the first answer's write had
   * failed, a later "practice" attempt would quietly become the scored one.
   *
   * And `retry` is only honoured on a question that IS already graded. Otherwise
   * the flag would be a free preview: send `retry: true`, read the correct
   * option out of the response, then send the real answer and collect full
   * marks. On an ungraded question the request is simply a normal attempt.
   */
  const isRetry = payload.retry === true && alreadyGraded;

  // A DPP is never "submitted" — the student just works through it and leaves.
  // Recording the graded answer HERE is what makes their practice count at all;
  // by the time they navigate away it is already durable. Best-effort: a
  // bookkeeping failure must never break the student's answer check.
  let scored = false;
  if (!isRetry) {
    try {
      // False when a row was already there — a re-check of a graded question
      // changed nothing, and saying otherwise would show marks that are not real.
      scored = await recordDppQuestionResult({
        dppId,
        questionId: question.id,
        userId: user.id,
        isCorrect: grade.isCorrect,
        marksAwarded,
        maxMarks,
        timeSpentSeconds: prepared.answer.timeSpent,
      });
    } catch (error) {
      // Report it as unscored rather than showing a number that vanishes on the
      // next reload (edge case E7).
      scored = false;
      console.error("[dpp] failed to record checked answer", {
        dppId,
        questionId: question.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // The student's running total. Returning it here is what lets the score move
  // the moment an answer is graded, with no refetch — and it is server truth, so
  // a retry, a second tab or a lost write can never leave a fabricated number on
  // screen (plan D3). Built from the pre-write rows plus the one just inserted,
  // which is exact because the insert only lands when the question was absent.
  // Null when the record could not be read at all, so the client keeps its own.
  const progress = existingRows
    ? buildDppProgress(
        plan.questionIds,
        scored
          ? [
              ...existingRows,
              {
                dppId,
                questionId: question.id,
                isCorrect: grade.isCorrect,
                marksAwarded,
                maxMarks,
              },
            ]
          : existingRows,
      )
    : null;

  return {
    // `info` FIRST: on the local-fallback path it carries its own marksAwarded /
    // maxMarks, computed before the teacher's mark scheme was applied. The
    // authoritative values below must win.
    ...info,
    isCorrect: grade.isCorrect,
    is_correct: grade.isCorrect,
    questionId: question.id,
    question_id: question.id,
    // Did this answer count? False for a retry, and false when the write failed.
    scored,
    // What this question moved the score by. Always 0 when it did not count, so
    // the client can add it blindly.
    marksAwarded: scored ? marksAwarded : 0,
    marks_awarded: scored ? marksAwarded : 0,
    maxMarks: scored ? maxMarks : 0,
    max_marks: scored ? maxMarks : 0,
    progress,
  };
}

export async function submitGeneratedDpp(
  store: AppStore,
  user: StoredUser,
  dppId: string,
  payload: TestSubmissionPayload,
) {
  if (!isOgcodePostgresConfigured()) {
    throw new Error("DPP analytics database is not configured.");
  }
  const plan = await getDppPlanDetail(user.id, dppId);
  if (!plan) {
    throw new Error(`DPP ${dppId} was not found.`);
  }
  await assertTeacherDppStillAccessible(plan, user);
  const submitGate = await getStudentGate(user.id, user.role);
  // Teacher-shared DPPs bypass the premium gate (plan decision D3).
  if (plan.origin !== "teacher" && submitGate.enforced && !subjectVisibleUnderGate(plan.subject, submitGate)) {
    throwEntitlementForbidden("This DPP requires a subscription to its subject.");
  }

  const submittedAnswers = payload.answers ?? [];
  const answersMap = new Map<string, StoredUserAnswer>();
  submittedAnswers.forEach((rawAnswer) => {
    const normalized = normalizeAnswer(rawAnswer);
    if (normalized.questionId) {
      answersMap.set(normalized.questionId, normalized);
    }
  });

  // Teacher-shared DPP: score each question at the marks the teacher assigned
  // it in the source test, instead of the flat practice default.
  const scoringOverrides = await teacherDppScoringOverridesFor(plan, dppId);

  const analytics = await buildAnalyticsAttempts(
    store,
    user.id,
    plan.questionIds,
    answersMap,
    {
      scope: "dpp",
      assessmentId: dppId,
    },
    "dpp",
    scoringOverrides,
  );
  // G7: server-timed from the recorded start (POST dpps/:id/start); old
  // clients get their value clamped to [0, duration].
  const timing = await resolveAttemptTimeTaken({
    userId: user.id,
    kind: "dpp",
    assessmentId: dppId,
    durationSeconds: minutesToSeconds(plan.durationMinutes),
    clientSeconds: payload.timeTaken ?? payload.time_taken,
  });
  const timeTakenSeconds = timing.seconds;
  if (timing.source === "client") {
    console.warn("[dpp] time_taken_source=client (no recorded start)", { dppId });
  }
  const progressScore =
    plan.questionIds.length > 0
      ? Math.max(0, Math.round((analytics.correctAnswers / plan.questionIds.length) * 100))
      : 0;
  const { weakTopics, strongTopics } = buildLocalTopicSignals(analytics.gradedAttempts);
  const pendingResponse: AnalyticsDppAttemptResponse = {
    weak_topics: weakTopics,
    strong_topics: strongTopics,
    summary: "Your DPP was scored. Detailed progress analytics are being prepared.",
    recommendations: [
      "Review the explanations for every missed question.",
      "Revisit the original weak topics before starting the next DPP.",
      "Detailed DPP progress will update when analysis is ready.",
    ],
    resolved_topics: strongTopics.map((topic) => topic.topic).filter((topic) => plan.weakTopics.includes(topic)),
    still_weak_topics:
      weakTopics.length > 0
        ? weakTopics.map((topic) => topic.topic)
        : plan.weakTopics,
    progress_score: progressScore,
    completed: true,
  };
  const persistInput: PersistDppAttemptInput = {
    userId: user.id,
    dppId,
    title: plan.title,
    sourceTestResultId: plan.sourceTestResultId,
    focusTopics: plan.weakTopics,
    timeTakenSeconds,
    answers: analytics.userAnswers,
    response: pendingResponse,
    analysisStatus: "pending",
    analysisError: null,
    // Marks-based result, persisted only for teacher-shared DPPs. Auto DPPs
    // keep NULL: they have no teacher mark scheme, and a NULL here is what
    // keeps them out of the teacher's practice leaderboard (rather than
    // ranking them as a zero score).
    ...(scoringOverrides
      ? {
          score: analytics.score,
          totalMarks: analytics.totalMarks,
          percentage: safePercentage(analytics.score, analytics.totalMarks),
        }
      : {}),
  };

  // Mirror every graded answer into the per-question table the teacher's
  // practice board reads. DO NOTHING on conflict means answers the student
  // already checked keep their original grading — this only fills in anything a
  // full submit covered that the per-question path did not.
  try {
    await recordDppQuestionResults(
      analytics.gradedAttempts
        .filter((attempt) => attempt.answered)
        .map((attempt) => ({
          dppId,
          questionId: attempt.question_id,
          userId: user.id,
          isCorrect: attempt.is_correct,
          marksAwarded: attempt.marks_awarded,
          maxMarks: attempt.max_marks,
          timeSpentSeconds: attempt.time_spent_seconds,
        })),
    );
  } catch (error) {
    console.error("[dpp] failed to record submitted answers", {
      dppId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // ODG Phase 3: a Question-Bag-sourced DPP carries its owning workspace; the
  // workspace owner is the teacher credited when this DPP resolves weak topics.
  // Best-effort — a failed lookup just skips teacher crediting, never the analysis.
  let dppTeacherId: string | null = null;
  if (plan.workspaceId) {
    try {
      const workspace = await getWorkspaceById(plan.workspaceId);
      dppTeacherId = workspace?.ownerUserId ?? null;
    } catch (error) {
      console.error("[assessments] ODG teacher lookup failed for DPP workspace", {
        dppId,
        workspaceId: plan.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const analysisRequest: AnalyticsDppAttemptRequest = {
    user_id: user.id,
    dpp_id: dppId,
    title: plan.title,
    source_test_result_id: plan.sourceTestResultId,
    focus_topics: plan.weakTopics,
    graded_attempts: analytics.gradedAttempts,
    time_taken_seconds: timeTakenSeconds,
    source_type: "dpp",
    scoring_policy: {
      correct_marks: DEFAULT_TEST_SCORING_POLICY.correctMarks,
      incorrect_marks: DEFAULT_TEST_SCORING_POLICY.incorrectMarks,
      unattempted_marks: DEFAULT_TEST_SCORING_POLICY.unattemptedMarks,
      partial_credit_policy: DEFAULT_TEST_SCORING_POLICY.partialCreditPolicy,
      negative_marking_mode: DEFAULT_TEST_SCORING_POLICY.negativeMarkingMode,
    },
    workspace_id: dppTeacherId ? plan.workspaceId : null,
    teacher_id: dppTeacherId,
  };

  let persistedAttempt = await persistDppAttemptResult(persistInput);
  await consumeAttemptStartQuietly(timing.startId, persistedAttempt.id);

  try {
    const jobId = await enqueueAnalysisJob({
      id: `analysis_${persistedAttempt.id}`,
      userId: user.id,
      kind: "dpp",
      payload: {
        attemptId: persistedAttempt.id,
        persistInput: {
          ...persistInput,
          id: persistedAttempt.id,
        },
        request: analysisRequest,
      },
    });
    kickAnalysisJobAfterResponse(jobId);
  } catch (enqueueError) {
    const fallback = recordAnalyticsFallback({
      scope: "submitDpp",
      userId: user.id,
      assessmentId: dppId,
      err: enqueueError,
    });
    persistedAttempt = await persistDppAttemptResult({
      ...persistInput,
      id: persistedAttempt.id,
      analysisStatus: "failed",
      analysisError: `${ANALYTICS_DEGRADED_REASON} (${fallback.reason})`,
    });
  }

  updateUserStreak(store, user.id);
  updateUserStudyTime(user, timeTakenSeconds);
  const dailyActivity = getOrCreateDailyActivity(store, user.id);
  dailyActivity.questionsPracticed += analytics.correctAnswers + analytics.wrongAnswers;
  // Points only on the FIRST completed attempt per (user, dpp) — bug G6.
  // Teacher-shared DPPs score at the teacher's own marks; those are never paid
  // out 1:1 as platform points (see teacherDppPlatformPoints).
  const platformPoints = scoringOverrides
    ? teacherDppPlatformPoints(analytics.score, analytics.totalMarks)
    : analytics.score;
  let pointsAwarded = 0;
  let alreadyRewarded = false;
  if (platformPoints > 0) {
    const claim = await claimPointAward(
      user.id,
      assessmentAwardKey("dpp", dppId),
      platformPoints,
      persistedAttempt.id,
    );
    if (claim) {
      awardPoints(store, user.id, platformPoints, "dpp", `Completed DPP: ${plan.title}`, persistedAttempt.id);
      pointsAwarded = platformPoints;
    } else {
      alreadyRewarded = true;
    }
  }

  const result = {
    id: persistedAttempt.id,
    dppId: dppId,
    dpp_id: dppId,
    pointsAwarded,
    points_awarded: pointsAwarded,
    alreadyRewarded,
    already_rewarded: alreadyRewarded,
    summary: persistedAttempt.summary,
    recommendations: persistedAttempt.recommendations,
    resolvedTopics: persistedAttempt.resolvedTopics,
    resolved_topics: persistedAttempt.resolvedTopics,
    stillWeakTopics: persistedAttempt.stillWeakTopics,
    still_weak_topics: persistedAttempt.stillWeakTopics,
    progressScore: persistedAttempt.progressScore,
    progress_score: persistedAttempt.progressScore,
    completed: persistedAttempt.completed,
    analysisStatus: persistedAttempt.analysisStatus ?? "complete",
    analysis_status: persistedAttempt.analysisStatus ?? "complete",
    analysisError: persistedAttempt.analysisError ?? null,
    analysis_error: persistedAttempt.analysisError ?? null,
    createdAt: persistedAttempt.createdAt,
    created_at: persistedAttempt.createdAt,
    answers: persistedAttempt.answers,
  };

  return persistedAttempt.analysisStatus === "failed"
    ? withDegradedPayload(result, persistedAttempt.analysisError ?? ANALYTICS_DEGRADED_REASON)
    : result;
}

export function listPracticeQuestions(
  store: AppStore,
  user: StoredUser,
  filters: { subject?: string | null; difficulty?: string | null; type?: string | null },
) {
  return store.questions
    .filter((question) => {
      const matchesSubject = !filters.subject || question.subject === normalizeSubject(filters.subject);
      const matchesDifficulty = !filters.difficulty || question.difficulty === normalizeDifficulty(filters.difficulty);
      const matchesType = !filters.type || question.questionType === filters.type;
      return matchesSubject && matchesDifficulty && matchesType;
    })
    .map((question) =>
      serializeQuestion(store, user.id, question, {
        includeCorrectFields: false,
        presentationContext: {
          scope: "practice",
          assessmentId: "practice-list",
          attemptKey: store.practiceAttempts.filter(
            (attempt) => attempt.userId === user.id && attempt.questionId === question.id,
          ).length + 1,
        },
      }),
    );
}

export async function listOgcodeQuestionChapters(
  store: AppStore,
  user: StoredUser,
  subject: string,
) {
  const normalizedSubject = normalizeSubject(subject);

  // Chapter lists are an enumeration surface: without this, a JEE-mode student
  // could still read the whole Biology chapter tree via ?subject=biology.
  const scope = await getStudentScope(user.id, user.role);
  if (!subjectVisibleUnderMode(normalizedSubject, scope)) return [];

  const chapters = new Set<string>();

  store.questions.forEach((question) => {
    if (question.subject === normalizedSubject && question.chapter) {
      chapters.add(question.chapter);
    }
  });

  try {
    const catalogChapters = await listOgcodeCatalogChapters(normalizedSubject);
    catalogChapters.forEach((chapter) => {
      if (chapter) {
        chapters.add(chapter);
      }
    });
  } catch {
    // Fall back to the local seeded store.
  }

  return [...chapters].sort((left, right) => left.localeCompare(right));
}

export async function listOgcodeQuestionPage(
  store: AppStore,
  user: StoredUser,
  filters: OgcodeQuestionListFilters,
): Promise<OgcodeQuestionPage> {
  const requestedLimit = clampOgcodePageSize(filters.limit);
  const offset = Math.max(0, Math.trunc(filters.offset ?? 0));
  const chapters = normalizeOgcodeChaptersFilter(filters.chapters);
  const status = normalizeOgcodeStatusFilter(filters.status);

  // Phase 1.4 entitlement gate + Study Mode. Free → fixed 500-question sample
  // pool; premium → full bank scoped to entitled subjects. Study Mode narrows
  // that further to the subjects of the student's chosen mode (JEE/NEET/PCMB),
  // and `scope.subjects` is the intersection of the two.
  const scope = await getStudentScope(user.id, user.role);
  const gate = scope.gate;
  const isFree = gate.enforced && !gate.anyPremium;
  const isPremium = gate.enforced && gate.anyPremium;
  // True when the scope actually removes something — either half may be the
  // reason, so subject filtering below keys off this rather than `isPremium`.
  const scoped = isPremium || scope.enforced;
  const emptyPage = (total: number): OgcodeQuestionPage => ({
    items: [],
    total,
    limit: requestedLimit,
    offset,
    hasMore: false,
  });

  // Request for a subject outside the scope (unentitled OR out of mode) returns
  // nothing. A filter chip that yields no rows is not an error.
  if (scoped && filters.subject) {
    const requested = canonicalSubject(filters.subject);
    if (requested && !scope.subjects.includes(requested)) return emptyPage(0);
  }
  // Multi-subject filter: strip subjects outside the scope.
  if (scoped && filters.subjects?.length) {
    const allowed = clampSubjectsToScope(filters.subjects, scope);
    if (!allowed?.length) return emptyPage(0);
    // eslint-disable-next-line no-param-reassign
    filters = { ...filters, subjects: allowed };
  }
  // Free pool is capped at the first FREE_SAMPLE_POOL_SIZE questions.
  if (isFree && offset >= FREE_SAMPLE_POOL_SIZE) return emptyPage(FREE_SAMPLE_POOL_SIZE);
  const limit = isFree ? Math.min(requestedLimit, FREE_SAMPLE_POOL_SIZE - offset) : requestedLimit;

  const attemptState = await buildOgcodeAttemptState(store, user.id);
  if (status === "fresh") {
    attemptState.finishedIds = new Set(await listOgcodeFinishedQuestionIds(user.id).catch(() => []));
  }

  const localQuestionsById = new Map<string, StoredQuestion>();
  const localIds: string[] = [];
  store.questions.forEach((question) => {
    localQuestionsById.set(question.id, question);
    if (matchesLocalOgcodeQuestion(question, { ...filters, chapters, status }, attemptState)) {
      // Hide local questions outside the scope (unentitled OR out of mode).
      if (scoped && !ogcodeSubjectVisible(question.subject, scope)) return;
      // Free students only ever see the fixed free pool (security audit 03/12/2026).
      if (isFree && !isInOgcodeFreePool(question.id)) return;
      localIds.push(question.id);
    }
  });

  // §10 Liked filter for the local-fixture path (the catalog path filters in
  // SQL via likedByUserId). Restrict local IDs to the user's liked set.
  if (filters.likedOnly && localIds.length) {
    try {
      const likedLocal = await getOgcodeLikeInfoMap(user.id, localIds);
      const kept = localIds.filter((id) => likedLocal.get(id)?.likedByMe);
      localIds.length = 0;
      localIds.push(...kept);
    } catch {
      // On a likes-store failure, fall back to showing none rather than all.
      localIds.length = 0;
    }
  }

  let catalogOverlap = new Map<string, StoredQuestion>();
  try {
    catalogOverlap = localIds.length ? await getOgcodeCatalogQuestionMap(localIds) : new Map<string, StoredQuestion>();
  } catch {
    catalogOverlap = new Map<string, StoredQuestion>();
  }

  const localOnlyIds = localIds.filter((questionId) => !catalogOverlap.has(questionId));
  const localPageIds = localOnlyIds.slice(offset, offset + limit);
  const remainingLimit = Math.max(0, limit - localPageIds.length);
  const remoteOffset = Math.max(0, offset - localOnlyIds.length);
  const solvedCatalogIds = [...attemptState.solvedIds];

  const remotePage = remainingLimit && !(status === "solved" && solvedCatalogIds.length === 0)
    ? await listOgcodeCatalogQuestionPage({
        subject: filters.subject,
        // Subject scoping (entitlements ∩ study mode):
        //   - explicit subject picks (already intersected with the scope above)
        //     → honor them, so "select Biology" shows only Biology;
        //   - a singular ?subject= filter → let it apply alone (already checked
        //     against the scope), don't also clamp to the whole scope;
        //   - no subject filter at all → restrict to the scope, but only when
        //     the scope actually narrows (narrowingSubjectsFilter), so an
        //     unscoped request still sees `mixed`/legacy-subject rows.
        // Unscoped users pass their picks straight through.
        subjects: scoped
          ? (filters.subjects?.length
              ? filters.subjects
              : (filters.subject ? null : narrowingSubjectsFilter(scope)))
          : (filters.subjects ?? null),
        difficulty: filters.difficulty,
        type: filters.type,
        search: filters.search,
        chapters,
        classes: filters.classes ?? null,
        occurrences: filters.occurrences ?? null,
        concepts: filters.concepts ?? null,
        pyqOnly: filters.pyqOnly ?? false,
        contributedOnly: filters.contributedOnly ?? false,
        includeIds: status === "solved" ? solvedCatalogIds : null,
        excludeIds:
          status === "unsolved"
            ? solvedCatalogIds
            : status === "fresh"
              ? [...new Set([...solvedCatalogIds, ...(attemptState.finishedIds ?? [])])]
              : null,
        likedByUserId: filters.likedOnly ? user.id : null,
        freePoolOnly: isFree,
        limit: remainingLimit,
        offset: remoteOffset,
      }).catch(() => ({ items: [], total: 0 }))
    : { items: [], total: 0 };

  const items = [
    ...localPageIds
      .map((questionId) => localQuestionsById.get(questionId))
      .filter((question): question is StoredQuestion => Boolean(question))
      .map((question) => serializeOgcodeQuestionPreview(question, attemptState)),
    ...remotePage.items.map((question) => serializeOgcodeQuestionPreview(question, attemptState)),
  ];

  // OGCode Scoring V2: the "Attempted" badge derives from the persisted
  // progress flag, which also covers hint/answer reveals without a submission
  // — practice_attempts alone only records terminal outcomes under V2.
  if (isFeatureEnabled("ogcodeScoringV2") && items.length) {
    try {
      const progressMap = await getOgcodeQuestionProgressMap(
        user.id,
        items.map((item) => item.id),
      );
      for (const item of items) {
        if (progressMap.get(item.id)?.attempted && item.status === "unattempted") {
          item.attempted = true;
          item.status = "attempted";
        }
      }
    } catch {
      // Badge enrichment is best-effort; the list must render regardless.
    }
  }

  // §10 Liked enrichment: public like count + this viewer's liked flag per card.
  if (items.length) {
    try {
      const likeMap = await getOgcodeLikeInfoMap(user.id, items.map((item) => item.id));
      for (const item of items) {
        const info = likeMap.get(item.id);
        item.likeCount = info?.count ?? 0;
        item.likedByMe = info?.likedByMe ?? false;
      }
    } catch {
      // Best-effort; cards render without like counts on a likes-store failure.
    }
  }

  // Free pool: clamp the reported total to the sample-pool size.
  const total = isFree
    ? Math.min(localOnlyIds.length + remotePage.total, FREE_SAMPLE_POOL_SIZE)
    : localOnlyIds.length + remotePage.total;

  return {
    items,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total,
  };
}

export async function listOgcodeQuestions(
  store: AppStore,
  user: StoredUser,
  filters: { subject?: string | null; difficulty?: string | null; type?: string | null },
) {
  const questions = await getOgcodeQuestionBank(store);
  const scope = await getStudentScope(user.id, user.role);
  const gate = scope.gate;
  const filtered = questions.filter((question) => {
    const matchesSubject = !filters.subject || question.subject === normalizeSubject(filters.subject);
    const matchesDifficulty = !filters.difficulty || question.difficulty === normalizeDifficulty(filters.difficulty);
    const matchesType = !filters.type || question.questionType === filters.type;
    if (!(matchesSubject && matchesDifficulty && matchesType)) return false;
    // Scope = entitlements ∩ study mode. Free users still see the sample pool,
    // but mode-scoped — hence ogcodeSubjectVisible rather than the premium rule.
    if (!ogcodeSubjectVisible(question.subject, scope)) return false;
    return true;
  });
  // Free students: only the fixed free pool, at most FREE_SAMPLE_POOL_SIZE of it
  // (security audit 03/12/2026). Premium keeps the full list: the question page
  // builds its Next/Previous queue from this route (code review 08/12/2026).
  const scoped =
    gate.enforced && !gate.anyPremium
      ? filtered.filter((question) => isInOgcodeFreePool(question.id)).slice(0, FREE_SAMPLE_POOL_SIZE)
      : filtered;
  return scoped
    .map((question) =>
      serializeQuestion(store, user.id, question, {
        includeCorrectFields: false,
        presentationContext: {
          scope: "practice",
          assessmentId: "ogcode-list",
          attemptKey: store.practiceAttempts.filter(
            (attempt) => attempt.userId === user.id && attempt.questionId === question.id,
          ).length + 1,
        },
      }),
    );
}

function hasAttemptedPractice(store: AppStore, userId: string, questionId: string): boolean {
  return store.practiceAttempts.some((attempt) => attempt.userId === userId && attempt.questionId === questionId);
}

/** Throws `premium_required` (403) unless this student may open the question. */
export async function assertOgcodeQuestionOpen(
  store: AppStore,
  user: StoredUser,
  resolved: ResolvedQuestion,
  scope: Awaited<ReturnType<typeof getStudentScope>>,
): Promise<void> {
  if (!scope.gate.enforced) return;
  let attemptedBefore = hasAttemptedPractice(store, user.id, resolved.question.id);
  if (!attemptedBefore && isFeatureEnabled("ogcodeScoringV2") && resolved.source === "catalog") {
    try {
      attemptedBefore = (await getOgcodeQuestionProgress(user.id, resolved.question.id)).attempted;
    } catch {
      attemptedBefore = false;
    }
  }
  const open = await canOpenOgcodeQuestion(user, resolved.question, scope, { attemptedBefore });
  if (!open) throwOgcodeQuestionLocked(scope);
}

export async function getPracticeQuestionDetail(store: AppStore, user: StoredUser, questionId: string) {
  const resolved = await resolvePracticeQuestion(store, questionId);

  // Out-of-mode catalog question (a shared link, a stale bookmark, a hand-typed
  // id). Refuse with a 403 the UI turns into a "switch mode?" interstitial —
  // UNLESS the student has already attempted it, because their own history must
  // stay readable in every mode (plan §3.3).
  const scope = await getStudentScope(user.id, user.role);
  if (!subjectVisibleUnderMode(resolved.question.subject, scope)) {
    const attemptedBefore = store.practiceAttempts.some(
      (attempt) => attempt.userId === user.id && attempt.questionId === resolved.question.id,
    );
    if (!attemptedBefore) {
      throwOutOfModeForbidden(resolved.question.subject, scope);
    }
  }
  // Security audit 03/12/2026: free students only open the fixed free pool,
  // premium students only their own subjects (plus their history, QOTD and
  // friend challenges). Before this any id opened for anyone.
  await assertOgcodeQuestionOpen(store, user, resolved, scope);

  const base = serializeQuestion(store, user.id, resolved.question, {
    includeCorrectFields: false,
    presentationContext: {
      scope: "practice",
      assessmentId: questionId,
      attemptKey: store.practiceAttempts.filter(
        (attempt) => attempt.userId === user.id && attempt.questionId === resolved.question.id,
      ).length + 1,
    },
  });

  // §10 Liked Questions: public count + this viewer's flag (flag-independent).
  let serialized: typeof base & { likeCount?: number; likedByMe?: boolean } = base;
  try {
    const like = await getOgcodeLikeInfo(user.id, resolved.question.id);
    serialized = { ...base, likeCount: like.count, likedByMe: like.likedByMe };
  } catch {
    // Best-effort; the question renders without a like count on a store failure.
  }

  // OGCode Scoring V2: surface the persisted attempt/reveal state so the client
  // can restore a mid-loop session (attempts already burned survive a refresh)
  // and knows which decay already applies. Catalog questions only.
  if (isFeatureEnabled("ogcodeScoringV2") && resolved.source === "catalog") {
    const progress = await getOgcodeQuestionProgress(user.id, resolved.question.id);
    const cap = OGCODE_ATTEMPT_CAPS[resolved.question.questionType];
    const terminal = progress.firstTerminalAt !== null;
    const attemptsRemaining =
      cap === undefined ? (terminal ? 0 : 1) : Math.max(0, cap - progress.totalAttempts);
    return {
      ...serialized,
      scoringV2: true,
      scoring_v2: true,
      attemptsUsed: progress.totalAttempts,
      attempts_used: progress.totalAttempts,
      attemptsRemaining: terminal ? 0 : attemptsRemaining,
      attempts_remaining: terminal ? 0 : attemptsRemaining,
      attemptCap: cap ?? 1,
      attempt_cap: cap ?? 1,
      progressAttempted: progress.attempted,
      progress_attempted: progress.attempted,
      hintRevealed: progress.hintRevealed,
      hint_revealed: progress.hintRevealed,
      answerRevealed: progress.answerRevealed,
      answer_revealed: progress.answerRevealed,
      terminalReached: terminal,
      terminal_reached: terminal,
    };
  }

  return serialized;
}

function getOrCreateSubjectRank(store: AppStore, userId: string, subject: string): StoredSubjectRank {
  let entry = store.subjectRanks.find((row) => row.userId === userId && row.subject === subject);
  if (!entry) {
    entry = {
      userId,
      subject,
      questionsSolved: 0,
      rankScore: 0,
      latitude: null,
      longitude: null,
      locationShared: false,
      updatedAt: new Date().toISOString(),
    };
    store.subjectRanks.push(entry);
  }
  return entry;
}

/** JEE MSQ tier inputs: the student's selection split against the correct set. */
function msqSelectionBreakdown(question: StoredQuestion, answer: StoredUserAnswer) {
  const correct = new Set(question.correctOptions ?? []);
  let correctChosen = 0;
  let wrongChosen = 0;
  for (const option of new Set(answer.selectedOptions ?? [])) {
    if (correct.has(option)) {
      correctChosen += 1;
    } else {
      wrongChosen += 1;
    }
  }
  return { totalCorrectOptions: correct.size, correctChosen, wrongChosen };
}

/** JEE Matrix Match per-row inputs: submitted pairs split against correct_pairs. */
function matrixRowBreakdown(question: StoredQuestion, answer: StoredUserAnswer) {
  const correctPairs = question.matrixData?.correct_pairs ?? [];
  const correctSet = new Set(correctPairs.map(([a, b]) => `${a}:${b}`));
  let correctRows = 0;
  let wrongRows = 0;
  for (const key of new Set((answer.matrixPairs ?? []).map(([a, b]) => `${a}:${b}`))) {
    if (correctSet.has(key)) {
      correctRows += 1;
    } else {
      wrongRows += 1;
    }
  }
  return { totalRows: correctPairs.length, correctRows, wrongRows };
}

/**
 * OGCode Scoring V2 submission flow (V1/OGCODE_SCORING_ALGORITHM.md, Phase 3).
 * Correctness has already been decided by the untouched grading pipeline; this
 * owns the attempt loop and the CS_core points.
 *
 * Loop shape: MCQ gets 3 graded tries, Numerical/Range get 4; MSQ, Matrix
 * Match, and Subjective are terminal on their only submission. A session is
 * terminal on a correct answer or on cap exhaustion (checked against the
 * ATOMICALLY returned attempt count — never read-then-check). Everything with
 * blast radius beyond this session (practice_attempts row → AI-mentor history
 * + profile accuracy, ogcode_questions global counters, streaks, points) fires
 * ONLY on the terminal outcome, never on a mid-loop retry (§0.4 rule).
 */
async function submitPracticeQuestionScoringV2(
  store: AppStore,
  user: StoredUser,
  question: StoredQuestion,
  answer: StoredUserAnswer,
  context: {
    isCorrect: boolean;
    info: ReturnType<typeof toPresentedGradeInfo>;
    attemptedBefore: boolean;
    solvedBefore: boolean;
  },
) {
  const { isCorrect, info, attemptedBefore, solvedBefore } = context;

  const progress = await incrementOgcodeAttempt(user.id, question.id);
  // Re-attempts of a finished question still grade + record, but never
  // re-score (rule 1). A mid-session hint reveal flips `attempted` without
  // finishing the question, so the re-attempt signal is first_terminal_at,
  // not the attempted flag.
  const hadTerminalBefore = progress.firstTerminalAt !== null;

  const cap = OGCODE_ATTEMPT_CAPS[question.questionType];
  const capExhausted = !isCorrect && cap !== undefined && progress.totalAttempts >= cap;
  const isTerminal = hadTerminalBefore || cap === undefined || isCorrect || capExhausted;

  if (!isTerminal) {
    // Mid-loop wrong answer: retries remain. Deliberately NO `info` spread —
    // correctAnswerText/explanation must not leak while the student can still
    // try again — and no attempt-log/stats/points writes.
    const remaining = Math.max(0, (cap ?? 0) - progress.totalAttempts);
    return {
      isCorrect: false,
      is_correct: false,
      terminal: false,
      attemptsUsed: progress.totalAttempts,
      attempts_used: progress.totalAttempts,
      attemptsRemaining: remaining,
      attempts_remaining: remaining,
      already_solved: solvedBefore,
      resultScore: 0,
      result_score: 0,
      pointsAwarded: 0,
      points_awarded: 0,
    };
  }

  if (capExhausted) {
    // Forced "Show Answer" routes through the same reveal implementation as a
    // manual hint/answer click, so `attempted` + `answer_revealed` persist and
    // reopening the question later can never earn a fresh full-score run.
    await markOgcodeRevealed(user.id, question.id, "answer");
  }

  const scored = computeOgcodeScore({
    questionType: question.questionType,
    difficulty: question.difficulty,
    isCorrect,
    timeSpentSeconds: answer.timeSpent,
    totalAttempts: progress.totalAttempts,
    hintRevealed: progress.hintRevealed,
    answerRevealed: progress.answerRevealed || capExhausted,
    attemptedBeforeSession: hadTerminalBefore,
    msq: question.questionType === "msq" ? msqSelectionBreakdown(question, answer) : undefined,
    matrix: question.questionType === "matrix_match" ? matrixRowBreakdown(question, answer) : undefined,
  });

  store.practiceAttempts.unshift({
    id: createId("practice"),
    userId: user.id,
    questionId: question.id,
    isCorrect,
    timeSpent: answer.timeSpent,
    selectedOptions: answer.selectedOptions,
    matrixPairs: answer.matrixPairs,
    answerSubmitted:
      answer.answerText ??
      (answer.selectedOption !== null ? String(answer.selectedOption) : null),
    createdAt: new Date().toISOString(),
    attemptNumber: progress.totalAttempts,
    hintUsed: progress.hintRevealed,
    answerRevealed: progress.answerRevealed || capExhausted,
  });

  // §9 stats: this is a first-ever terminal outcome iff no prior terminal
  // existed; first-try-correct iff that first outcome was correct on attempt 1.
  const firstAttempt = !hadTerminalBefore;
  const firstAttemptCorrect = firstAttempt && isCorrect && progress.totalAttempts === 1;
  try {
    await incrementOgcodeCatalogQuestionStats(question.id, isCorrect, {
      timeSpentSeconds: answer.timeSpent,
      firstAttempt,
      firstAttemptCorrect,
    });
  } catch {
    // Keep the attempt flow working even when the catalog DB is temporarily unavailable.
  }

  let statsMessage: Awaited<ReturnType<typeof getOgcodeQuestionStatsMessage>> = null;
  try {
    statsMessage = await getOgcodeQuestionStatsMessage(question.id, {
      timeSpentSeconds: answer.timeSpent,
      isCorrect,
    });
  } catch {
    statsMessage = null;
  }

  const dailyActivity = getOrCreateDailyActivity(store, user.id);
  if (!attemptedBefore) {
    dailyActivity.questionsPracticed += 1;
    updateUserStreak(store, user.id);
  }

  const awarded = hadTerminalBefore ? 0 : scored.score;
  if (awarded !== 0) {
    applyOgcodeScoreDelta(
      store,
      user.id,
      awarded,
      `${isCorrect ? "Solved" : "Attempted"} ${question.difficulty} ${question.subject} question in ${answer.timeSpent}s (attempt ${progress.totalAttempts})`,
      question.id,
    );
  }
  if (isCorrect && !solvedBefore) {
    const subjectRank = getOrCreateSubjectRank(store, user.id, question.subject);
    subjectRank.questionsSolved += 1;
    subjectRank.rankScore += Math.max(0, awarded);
    subjectRank.updatedAt = new Date().toISOString();
  }

  await recordOgcodeTerminal(user.id, question.id, scored.score);

  // §13 Friend Challenge: on a first-ever terminal outcome, complete any
  // pending challenges this student had for the question and notify each
  // sender. Only on the first terminal (not re-attempts) to avoid re-notifying.
  if (!hadTerminalBefore) {
    try {
      const senders = await completeOgcodeChallengesForAttempt(
        user.id,
        question.id,
        scored.score,
        answer.timeSpent,
      );
      const mins = Math.floor(answer.timeSpent / 60);
      const secs = answer.timeSpent % 60;
      const timeLabel = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
      await Promise.all(
        senders.map((s) =>
          createNotification(s.fromUserId, {
            type: "info",
            title: "OG Challenge attempted",
            message: `${user.name} attempted the OG challenge in ${timeLabel} and scored ${scored.score}`,
            href: `/ogcode/${question.id}`,
          }).catch(() => undefined),
        ),
      );
    } catch {
      // Challenge completion is best-effort; never block the submission.
    }
  }

  return {
    isCorrect,
    is_correct: isCorrect,
    terminal: true,
    attemptsUsed: progress.totalAttempts,
    attempts_used: progress.totalAttempts,
    attemptsRemaining: 0,
    attempts_remaining: 0,
    already_solved: solvedBefore || hadTerminalBefore,
    resultScore: scored.score,
    result_score: scored.score,
    pointsAwarded: awarded,
    points_awarded: awarded,
    basePoints: scored.maxScore,
    base_points: scored.maxScore,
    maxPoints: scored.maxScore,
    max_points: scored.maxScore,
    timeSpentSeconds: answer.timeSpent,
    time_spent_seconds: answer.timeSpent,
    scoreReasons: scored.reasons,
    score_reasons: scored.reasons,
    statsMessage,
    stats_message: statsMessage,
    ...info,
  };
}

/**
 * §9 add-on: record this student's option choice(s) on EVERY submission and
 * attach the public per-option response distribution (in the viewer's displayed
 * order) to the result so the UI can show "N% of submissions chose this".
 *
 * Every submit is counted — including a mid-loop wrong submit in the V2 retry
 * loop — so the denominator is all submissions of the question, and each
 * option's percentage is its share of those submissions. The distribution is
 * only attached to a terminal result (that's the only time the result view,
 * and therefore the pills, is shown). Choice questions only. Best-effort;
 * never blocks the submission.
 */
async function attachOgcodeOptionDistribution(
  result: Record<string, unknown>,
  question: StoredQuestion,
  answer: StoredUserAnswer,
  displayOrder: number[] | null,
): Promise<void> {
  if (question.questionType !== "mcq" && question.questionType !== "msq") return;
  const optionCount = question.options?.length ?? 0;
  if (optionCount <= 0) return;

  // selectedOption(s) are already remapped to canonical order by remapPresentedAnswer.
  const canonical =
    question.questionType === "msq"
      ? answer.selectedOptions ?? []
      : answer.selectedOption !== null && answer.selectedOption !== undefined
        ? [answer.selectedOption]
        : [];

  try {
    // Count this submission's option(s), terminal or not.
    await recordOgcodeOptionChoices(question.id, canonical);

    // Only compute + attach the distribution for a terminal outcome — a
    // non-terminal V2 retry stays in the question and shows no result view.
    if (result.terminal === false) return;
    const counts = await getOgcodeOptionCounts(question.id);
    const distribution = toDisplayedOptionDistribution(counts, optionCount, displayOrder);
    if (distribution) {
      result.optionDistribution = distribution;
      result.option_distribution = distribution;
    }
  } catch {
    // Distribution is best-effort telemetry; never block the submission.
  }
}

export async function submitPracticeQuestion(
  store: AppStore,
  user: StoredUser,
  questionId: string,
  payload: PracticeSubmissionPayload,
) {
  const resolved = await resolvePracticeQuestion(store, questionId);
  const question = resolved.question;
  // Security audit 03/12/2026: submit returns the right answer and explanation
  // even for a wrong try, so it needs the same lock as opening the question.
  const submitScope = await getStudentScope(user.id, user.role);
  if (!subjectVisibleUnderMode(question.subject, submitScope) && !hasAttemptedPractice(store, user.id, question.id)) {
    throwOutOfModeForbidden(question.subject, submitScope);
  }
  await assertOgcodeQuestionOpen(store, user, resolved, submitScope);
  const rawAnswer = normalizeAnswer(payload);
  rawAnswer.questionId = question.id;
  const prepared = remapPresentedAnswer(user.id, question, rawAnswer);
  const answer = prepared.answer;
  const grade = await gradePracticeAnswer(question, answer, user.id);
  const isCorrect = grade.isCorrect;
  const info = toPresentedGradeInfo(question, grade.info, prepared.displayOrder);

  const attemptedBefore = store.practiceAttempts.some(
    (attempt) => attempt.userId === user.id && attempt.questionId === question.id,
  );
  const solvedBefore = store.practiceAttempts.some(
    (attempt) => attempt.userId === user.id && attempt.questionId === question.id && attempt.isCorrect,
  );

  // OGCode Scoring V2 (V1/OGCODE_SCORING_ALGORITHM.md, Phase 3). Catalog
  // questions only — the in-memory "store" source is dev/test fixtures and
  // keeps legacy behavior. Flag off ⇒ the legacy path below runs unchanged.
  if (isFeatureEnabled("ogcodeScoringV2") && resolved.source === "catalog") {
    const result = await submitPracticeQuestionScoringV2(store, user, question, answer, {
      isCorrect,
      info,
      attemptedBefore,
      solvedBefore,
    });
    await attachOgcodeOptionDistribution(
      result as unknown as Record<string, unknown>,
      question,
      answer,
      prepared.displayOrder,
    );
    return result;
  }

  const practiceScore = calculateTimedPracticeScore(question.difficulty, answer.timeSpent, {
    isCorrect,
    alreadySolved: solvedBefore,
  });

  store.practiceAttempts.unshift({
    id: createId("practice"),
    userId: user.id,
    questionId: question.id,
    isCorrect,
    timeSpent: answer.timeSpent,
    selectedOptions: answer.selectedOptions,
    matrixPairs: answer.matrixPairs,
    answerSubmitted:
      answer.answerText ??
      (answer.selectedOption !== null ? String(answer.selectedOption) : null),
    createdAt: new Date().toISOString(),
  });

  // Awaited at the end, alongside the option distribution: the two write
  // different tables and the response reads neither's result.
  let catalogStats: Promise<void> = Promise.resolve();
  if (resolved.source === "store") {
    question.frequency += 1;
    if (isCorrect) {
      question.totalCorrect += 1;
    }
    question.acceptanceRate = question.frequency > 0 ? (question.totalCorrect / question.frequency) * 100 : 0;
  } else {
    // §9 warm-up: record time-to-correct + histogram in the legacy path too,
    // so the distribution has data before the flag flips. First-attempt
    // counters are V2-only (they need the progress row), so omitted here.
    catalogStats = incrementOgcodeCatalogQuestionStats(question.id, isCorrect, {
      timeSpentSeconds: answer.timeSpent,
    }).catch(() => {
      // Keep the attempt flow working even when the catalog DB is temporarily unavailable.
    });
  }

  const dailyActivity = getOrCreateDailyActivity(store, user.id);
  if (!attemptedBefore) {
    dailyActivity.questionsPracticed += 1;
    updateUserStreak(store, user.id);
  }

  if (isCorrect && !solvedBefore) {
    awardPoints(
      store,
      user.id,
      practiceScore.pointsAwarded,
      "practice",
      `Solved ${question.difficulty} ${question.subject} question in ${practiceScore.timeSpentSeconds}s (${practiceScore.speedBand})`,
      question.id,
    );

    const subjectRank = getOrCreateSubjectRank(store, user.id, question.subject);
    subjectRank.questionsSolved += 1;
    subjectRank.rankScore += practiceScore.pointsAwarded;
    subjectRank.updatedAt = new Date().toISOString();
  }

  const legacyResult = {
    isCorrect,
    is_correct: isCorrect,
    already_solved: solvedBefore,
    resultScore: practiceScore.resultScore,
    result_score: practiceScore.resultScore,
    pointsAwarded: practiceScore.pointsAwarded,
    points_awarded: practiceScore.pointsAwarded,
    basePoints: practiceScore.basePoints,
    base_points: practiceScore.basePoints,
    maxPoints: practiceScore.maxPoints,
    max_points: practiceScore.maxPoints,
    timeSpentSeconds: practiceScore.timeSpentSeconds,
    time_spent_seconds: practiceScore.timeSpentSeconds,
    targetTimeSeconds: practiceScore.targetTimeSeconds,
    target_time_seconds: practiceScore.targetTimeSeconds,
    speedMultiplier: practiceScore.speedMultiplier,
    speed_multiplier: practiceScore.speedMultiplier,
    speedBand: practiceScore.speedBand,
    speed_band: practiceScore.speedBand,
    ...info,
  };

  // Prod ships with the flag OFF, so catalog questions reach this legacy path —
  // record + attach the option distribution here too so it works either way.
  if (resolved.source === "catalog") {
    await Promise.all([
      catalogStats,
      attachOgcodeOptionDistribution(
        legacyResult as unknown as Record<string, unknown>,
        question,
        answer,
        prepared.displayOrder,
      ),
    ]);
  } else {
    await catalogStats;
  }

  return legacyResult;
}

export async function getOgcodeUserStats(store: AppStore, user: StoredUser) {
  const attempts = store.practiceAttempts.filter((attempt) => attempt.userId === user.id);
  const totalAttempts = attempts.length;
  const correctAttempts = attempts.filter((attempt) => attempt.isCorrect).length;
  const solvedCount = new Set(
    attempts.filter((attempt) => attempt.isCorrect).map((attempt) => attempt.questionId),
  ).size;
  const attemptedCount = new Set(attempts.map((attempt) => attempt.questionId)).size;
  const { total: catalogTotal } = await getOgcodeCatalogCounts();
  const storeIds = store.questions.map((question) => question.id);
  const catalogStoreOverlap = storeIds.length ? await getOgcodeCatalogQuestionMap(storeIds) : new Map<string, StoredQuestion>();
  const localOnlyCount = storeIds.filter((questionId) => !catalogStoreOverlap.has(questionId)).length;
  const totalQuestions = catalogTotal + localOnlyCount;
  const accuracy = totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : 0;
  const syllabusCoverage = totalQuestions > 0 ? Math.round((attemptedCount / totalQuestions) * 100) : 0;

  const leaderboardData = await getOgcodeLeaderboard(store, user, null);
  const myRank = leaderboardData.myRank;
  const streak = getOrCreateStreak(store, user.id);
  const doubtCount = store.doubtSessions.filter((session) => session.userId === user.id).length;

  return {
    rank: myRank,
    accuracy,
    solvedCount,
    solved_count: solvedCount,
    totalAttempts,
    total_attempts: totalAttempts,
    syllabusCoverage,
    syllabus_coverage: syllabusCoverage,
    streak: streak.currentStreak,
    achievements: {
      first_test: totalAttempts > 0,
      streak_7: streak.currentStreak >= 7 || streak.longestStreak >= 7,
      streak_30: streak.currentStreak >= 30 || streak.longestStreak >= 30,
      streak_100: streak.currentStreak >= 100 || streak.longestStreak >= 100,
      doubt_master: doubtCount >= 50,
      top_100: myRank !== null && myRank <= 100,
      perfect_score: store.testResults.some(r => r.userId === user.id && r.percentage >= 100),
      subject_master: false,
      night_owl: false,
      early_bird: false,
    }
  };
}

export async function getOgcodeSubjectRanks(store: AppStore, user: StoredUser) {
  // Subject arenas follow the mode: a JEE student has no Biology arena. Their
  // historical Biology rank is hidden from this view, never deleted.
  const rankScope = await getStudentScope(user.id, user.role);
  if (isUserPostgresConfigured() && isOgcodePostgresConfigured()) {
    const subjects = rankScope.enforced
      ? rankScope.modeSubjects
      : ["physics", "chemistry", "mathematics", "biology"];
    const rows = await Promise.all(
      subjects.map(async (subject) => {
        const entries = await buildLeaderboardEntriesFromDb(user, subject);
        const myEntry = entries.find((entry) => entry.isMe);
        return {
          subject,
          questionsSolved: myEntry?.questionsSolved ?? 0,
          questions_solved: myEntry?.questionsSolved ?? 0,
          rankScore: myEntry?.rankScore ?? 0,
          rank_score: myEntry?.rankScore ?? 0,
          rankPosition: myEntry?.rank ?? entries.length + 1,
          rank_position: myEntry?.rank ?? entries.length + 1,
        };
      }),
    );
    return rows.sort((left, right) => right.rankScore - left.rankScore);
  }

  // Fallback to in-memory store
  const rows = store.subjectRanks
    .filter((entry) => entry.userId === user.id && subjectVisibleUnderMode(entry.subject, rankScope))
    .sort((left, right) => right.rankScore - left.rankScore)
    .map((entry, index) => ({
      subject: entry.subject,
      questionsSolved: entry.questionsSolved,
      questions_solved: entry.questionsSolved,
      rankScore: entry.rankScore,
      rank_score: entry.rankScore,
      rankPosition: index + 1,
      rank_position: index + 1,
    }));

  return rows;
}

export async function getOgcodeIndexData(
  store: AppStore,
  user: StoredUser,
  filters: OgcodeQuestionListFilters,
): Promise<OgcodeIndexData> {
  const [subjectRanks, questionPage, userStats, chapters] = await Promise.all([
    getOgcodeSubjectRanks(store, user),
    listOgcodeQuestionPage(store, user, filters),
    getOgcodeUserStats(store, user),
    filters.subject ? listOgcodeQuestionChapters(store, user, filters.subject) : Promise.resolve(null),
  ]);

  return {
    questionPage,
    userStats,
    subjectRanks,
    chapters,
  };
}

async function buildLeaderboardEntriesFromDb(user: StoredUser, subject: string | null, location?: string | null) {
  const userPool = getUserPostgresPool();
  const ogcodePool = getOgcodePostgresPool();
  if (!userPool || !ogcodePool) return [];

  // 1. Get all students from user pool
  let users: Array<{ id: string; name: string; username?: string | null; avatar?: string | null; total_study_time?: number; streak?: number; location?: string | null }>;
  try {
    const usersResult = await userPool.query(`
      SELECT id, name, username, avatar, total_study_time, streak, location
      FROM origin_users
      WHERE role = 'student' ${location ? "AND location = $1" : ""}
    `, location ? [location] : []);
    users = usersResult.rows;
  } catch (err: any) {
    // If location column is missing, retry without the filter if possible, or throw
    if (err.message?.includes('column "location" does not exist')) {
      if (location) {
        throw new Error("Regional leaderboard is currently unavailable (location data not configured in database).");
      }
      const usersResult = await userPool.query(`
        SELECT id, name, username, avatar, total_study_time, streak
        FROM origin_users
        WHERE role = 'student'
      `);
      users = usersResult.rows;
    } else {
      throw err;
    }
  }

  if (users.length === 0) {
    return [];
  }

  // 2. Get performance data from ogcode pool. User/profile data lives in the
  // user database, so regional filtering must happen before this query instead
  // of joining origin_users from the OGCode connection.
  const subjectFilter = subject ? "AND subject = $1" : "";
  const userIdParamIndex = subject ? 2 : 1;
  const queryParams: unknown[] = [];
  if (subject) queryParams.push(subject);
  queryParams.push(users.map((entry) => entry.id));

  let resultsResult;
  try {
    resultsResult = await ogcodePool.query(`
      SELECT
        user_id,
        SUM(correct_answers) as total_solved,
        AVG(percentage) as avg_accuracy
      FROM analytics.test_results tr
      WHERE tr.user_id = ANY($${userIdParamIndex}::text[]) ${subjectFilter}
      GROUP BY user_id
    `, queryParams);
  } catch (error) {
    console.error("[buildLeaderboardEntriesFromDb] DB query failed, falling back to empty stats:", error);
    resultsResult = { rows: [] };
  }

  const statsMap = new Map();
  resultsResult.rows.forEach(row => {
    statsMap.set(row.user_id, {
      solved: parseInt(row.total_solved || 0),
      accuracy: parseFloat(row.avg_accuracy || 0)
    });
  });

  // 3. Combine and calculate rankScore
  const entries = users.map(u => {
    const stats = statsMap.get(u.id) || { solved: 0, accuracy: 0 };
    const studyMinutes = u.total_study_time || 0;

    // Efficiency Rating: solved / study_time (scaled)
    // If studyTime is 0, we use a default multiplier for solved questions
    const rankScore = studyMinutes > 0
      ? Number((stats.solved / studyMinutes).toFixed(3))
      : stats.solved * 0.1;

    return {
      userId: u.id,
      name: u.name,
      username: u.username ?? null,
      avatar: u.avatar || undefined,
      rankScore: rankScore,
      rank_score: rankScore,
      score: stats.solved * 10, // Simple XP proxy: 10 pts per solved
      studyTime: studyMinutes,
      questionsSolved: stats.solved,
      accuracy: stats.accuracy,
      location: u.location ?? null,
      isMe: u.id === user.id,
      is_me: u.id === user.id,
    };
  });

  // 4. Sort and Rank
  return entries
    .sort((a, b) => b.rankScore - a.rankScore)
    .map((entry, index) => ({
      ...entry,
      rank: index + 1
    }));
}

export async function getOgcodeLeaderboard(store: AppStore, user: StoredUser, subject: string | null, location?: string | null, limit?: number | null) {
  // Top-N cap chosen by the user (20/50/100/1000/all). Clamped to 1..1000
  // ("all" is capped at 1000 by the caller).
  const topN = clampLeaderboardLimit(limit);
  // Overall / regional Hall-of-Fame + the "national AIR" now rank by prestige
  // points (Phase 2) so OG-Code solves actually count toward rank, matching the
  // scoring modal. Subject "arena" boards keep their efficiency ranking below.
  // The overall / regional board is subject-agnostic and stays global — mode
  // must never shrink the leaderboard a student is ranked against. Only the
  // per-subject "arena" boards below are mode-scoped.
  if (!subject && isUserPostgresConfigured()) {
    return getGlobalPointsLeaderboard(user.id, location, topN);
  }

  if (subject) {
    const boardScope = await getStudentScope(user.id, user.role);
    // An off-mode arena returns the empty board rather than falling through to
    // another subject's rankings. Same shape as the populated path so callers
    // (and the render-loader's cached type) stay unchanged.
    if (!subjectVisibleUnderMode(subject, boardScope)) {
      return { leaderboard: [] as never[], myRank: null, my_rank: null };
    }
  }

  let entries;
  if (isUserPostgresConfigured() && isOgcodePostgresConfigured()) {
    entries = await buildLeaderboardEntriesFromDb(user, subject, location);
  } else {
    // Fallback: build entries from in-memory store
    const allSubjectRanks = store.subjectRanks;
    const rankedUsers = Array.from(
      allSubjectRanks
        .filter((entry) => {
          const matchesSubject = !subject || entry.subject === subject;
          const userEntry = store.users.find(u => u.id === entry.userId);
          const matchesLocation = !location || userEntry?.location === location;
          return matchesSubject && matchesLocation;
        })
        .reduce<Map<string, { solved: number; rankScore: number }>>((map, entry) => {
          const existing = map.get(entry.userId) ?? { solved: 0, rankScore: 0 };
          map.set(entry.userId, {
            solved: existing.solved + entry.questionsSolved,
            rankScore: existing.rankScore + entry.rankScore,
          });
          return map;
        }, new Map())
        .entries(),
    )
      .sort(([, a], [, b]) => b.rankScore - a.rankScore)
      .map(([userId, stats], index) => {
        const u = store.users.find((u) => u.id === userId);
        return {
          userId,
          name: u?.name ?? "Unknown",
          username: u?.username ?? null,
          avatar: u?.avatar ?? null,
          location: u?.location ?? null,
          questionsSolved: stats.solved,
          rankScore: stats.rankScore,
          accuracy: 0,
          streak: 0,
          xp: stats.solved * 10,
          isMe: userId === user.id,
          rank: index + 1,
        };
      });
    entries = rankedUsers;
  }

  const meEntry = entries.find((entry) => entry.isMe);
  const sliced = entries.slice(0, topN);
  // Always include the viewer's own entry so the client can pin their card,
  // even when they rank outside the top slice.
  const top =
    meEntry && !sliced.some((entry) => entry.userId === meEntry.userId)
      ? [...sliced, meEntry]
      : sliced;

  return {
    leaderboard: top,
    myRank: meEntry?.rank ?? null,
    my_rank: meEntry?.rank ?? null,
  };
}

export function updateOgcodeLocation(
  store: AppStore,
  user: StoredUser,
  payload: UpdateOgcodeLocationPayload,
) {
  const subject = payload.subject ? normalizeSubject(payload.subject) : "";
  if (!subject) {
    throw new Error("subject is required");
  }
  const entry = getOrCreateSubjectRank(store, user.id, subject);
  if (payload.share && payload.latitude != null && payload.longitude != null) {
    entry.latitude = Number(payload.latitude);
    entry.longitude = Number(payload.longitude);
    entry.locationShared = true;
  } else {
    entry.locationShared = false;
  }
  entry.updatedAt = new Date().toISOString();
  return { status: "updated" };
}

export async function getFocusAreas(store: AppStore, user: StoredUser) {
  const focusScope = await getStudentScope(user.id, user.role);
  const subjects = focusScope.enforced
    ? focusScope.modeSubjects
    : ["physics", "chemistry", "mathematics", "biology"];
  const questionBank = await getOgcodeQuestionBank(store);
  const totalBySubject = questionBank.reduce<Record<string, number>>((accumulator, question) => {
    accumulator[question.subject] = (accumulator[question.subject] ?? 0) + 1;
    return accumulator;
  }, {});

  // Fetch attempted question counts per subject from the database when available
  const attemptedBySubject: Record<string, number> = {};
  if (isOgcodePostgresConfigured()) {
    try {
      const ogcodePool = getOgcodePostgresPool();
      if (ogcodePool) {
        const result = await ogcodePool.query<{ subject: string; attempted: string }>(
          `SELECT subject, COUNT(DISTINCT question_id) AS attempted
           FROM analytics.test_results
           WHERE user_id = $1
           GROUP BY subject`,
          [user.id],
        );
        for (const row of result.rows) {
          attemptedBySubject[row.subject.toLowerCase()] = Number(row.attempted);
        }
      }
    } catch (error) {
      console.error("[getFocusAreas] DB query failed, falling back to store:", error);
      // Fall through to in-memory fallback below
    }
  }

  // Fallback: count attempted questions from the in-memory store
  if (Object.keys(attemptedBySubject).length === 0) {
    const attemptedQuestionIds = new Set<string>();
    store.practiceAttempts
      .filter((attempt) => attempt.userId === user.id)
      .forEach((attempt) => attemptedQuestionIds.add(attempt.questionId));
    store.testResults
      .filter((result) => result.userId === user.id)
      .flatMap((result) => result.answers)
      .forEach((answer) => attemptedQuestionIds.add(answer.questionId));

    const attemptedLookup = await buildQuestionLookup(store, [...attemptedQuestionIds]);
    attemptedLookup.forEach((question, questionId) => {
      if (attemptedQuestionIds.has(questionId)) {
        attemptedBySubject[question.subject] = (attemptedBySubject[question.subject] ?? 0) + 1;
      }
    });
  }

  return subjects
    .map((subject) => {
      const totalQuestions = totalBySubject[subject] ?? 0;
      const attemptedInSubject = attemptedBySubject[subject] ?? 0;
      const questionsLeft = Math.max(0, totalQuestions - attemptedInSubject);
      const dppsPending = store.dpps.filter(
        (dpp) => dpp.userId === user.id && dpp.subject === subject && !dpp.completed,
      ).length;
      const assignmentsPending = store.assignments.filter(
        (assignment) => assignment.userId === user.id && assignment.subject === subject && !assignment.completed,
      ).length;

      return {
        subject: subject[0].toUpperCase() + subject.slice(1),
        score: questionsLeft + dppsPending * 5 + assignmentsPending * 10,
        questionsLeft,
        questions_left: questionsLeft,
        dppsPending,
        dpps_pending: dppsPending,
        assignmentsPending,
        assignments_pending: assignmentsPending,
        completionRate: totalQuestions > 0 ? Math.round((attemptedInSubject / totalQuestions) * 100) : 100,
        completion_rate: totalQuestions > 0 ? Math.round((attemptedInSubject / totalQuestions) * 100) : 100,
      };
    })
    .sort((left, right) => right.score - left.score);
}

/**
 * The student's Question of the Day.
 *
 * Four questions are drawn platform-wide each night — one per subject bag
 * (see src/server/ogcode-daily-question.ts). This resolves WHICH of them this
 * student sees, from three derived values and no stored state:
 *
 *   cohort  = scope.subjects              study mode INTERSECT entitlements
 *   band    = eligibleClassBand()         11/12/dropper -> senior, 9/10 -> junior
 *   subject = cohort[istEpochDay % cohort.length]
 *
 * So every student with the same access sees the same question on the same day,
 * a multi-subject student rotates through their subjects, and someone who gains
 * a subject moves cohort on their very next request.
 *
 * Returns null — rather than throwing — whenever there is nothing to show: a
 * student starved by their study mode, a junior-band student while the bank is
 * class 11-12 only, or an unreachable catalog. The dashboard card already
 * renders an empty state for null, and a missing quest is not an error.
 */
export async function getChallengeOfTheDay(store: AppStore, user: StoredUser) {
  const scope = await getStudentScope(user.id, user.role);
  const band = eligibleClassBand(user.studentClass);
  // One clock read for both: reading the date key and the day number separately
  // could straddle midnight and look up day N's bag under day N+1's date.
  const now = Date.now();
  const dateKey = istDateKey(now);
  const subject = subjectForDay(scope.subjects, istEpochDay(now));
  if (!subject) {
    return null;
  }

  let challenge: StoredQuestion | null = null;
  try {
    const questionId = await getDailyQuestionId({ band, subject }, dateKey);
    // Contest imports stay hidden even if one was drawn before the draw
    // excluded them (the day's pick is persisted).
    challenge = questionId ? await getOgcodeCatalogQuestionById(questionId, { visibility: "ogcode" }) : null;
  } catch {
    challenge = null;
  }
  if (!challenge) {
    return null;
  }

  const data = serializeQuestion(store, user.id, challenge, {
    includeCorrectFields: false,
    // One presentation per student per day. presentOptions already keys on
    // userId, so the day is all that has to vary for the option order to stay
    // stable while the card is up and re-roll when tomorrow's question lands.
    presentationContext: {
      scope: "challenge",
      assessmentId: "challenge-of-the-day",
      attemptKey: dateKey,
    },
  });
  return {
    ...data,
    isSolved: store.practiceAttempts.some(
      (attempt) => attempt.userId === user.id && attempt.questionId === challenge.id && attempt.isCorrect,
    ),
  };
}
