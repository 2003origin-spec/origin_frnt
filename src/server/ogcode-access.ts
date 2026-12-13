import { createHash } from "node:crypto";

import { normalizeSubject } from "@/lib/entitlements";
import { eligibleClassBand } from "@/lib/qotd-eligibility";
import { subjectForDay } from "@/lib/qotd-rotation";
import { istDateKey, istEpochDay } from "@/lib/ist-day";
import { getDailyQuestionId } from "@/server/ogcode-daily-question";
import { getOgcodePostgresPool } from "@/server/postgres";
import { getOgcodeQuestionProgress } from "@/server/ogcode-progress";
import { getStudentScope, type StudentScope } from "@/server/study-scope";

/**
 * Who may open, answer or reveal an OG Code question (security audit 03/12/2026).
 *
 * Before this, the free "sample pool" was "the first 500 rows of whatever filter
 * you asked for", so a free student could walk the whole bank chapter by
 * chapter, and submit/reveal returned the right answer and explanation for any
 * id at all. Premium students could also open subjects they never bought.
 *
 * The free pool is now a FIXED set: a question is in it when the first byte of
 * md5(id) is below FREE_POOL_HASH_CUTOFF (about 8% of the bank). Node and
 * Postgres compute the same md5, so the list query and the per-question check
 * always agree, and no filter can widen it.
 */
export const FREE_POOL_HASH_CUTOFF = 21;

export function isInOgcodeFreePool(questionId: string): boolean {
  return createHash("md5").update(questionId, "utf8").digest()[0] < FREE_POOL_HASH_CUTOFF;
}

/** SQL twin of `isInOgcodeFreePool` for catalog queries. */
export function ogcodeFreePoolSql(column = "id"): string {
  return `get_byte(decode(md5(${column}), 'hex'), 0) < ${FREE_POOL_HASH_CUTOFF}`;
}

export type OgcodeAccessQuestion = { id: string; subject: string | null | undefined };

export type OgcodeAccessUser = { id: string; role?: string | null; studentClass?: string | null };

export type OgcodeAccessContext = {
  /** The student already has an attempt or progress row for this question. */
  attemptedBefore: boolean;
};

/** Pure part of the rule: true when the scope alone opens the question. */
export function ogcodeQuestionOpenByScope(question: OgcodeAccessQuestion, scope: StudentScope): boolean {
  const gate = scope.gate;
  if (!gate.enforced) return true;
  if (gate.anyPremium) {
    const canonical = normalizeSubject(question.subject);
    // mixed / legacy subjects are open to every paying student, as in the list.
    return !canonical || gate.subjects.includes(canonical);
  }
  return isInOgcodeFreePool(question.id);
}

async function isTodaysDailyQuestion(
  user: OgcodeAccessUser,
  questionId: string,
  scope: StudentScope,
): Promise<boolean> {
  const now = Date.now();
  const subject = subjectForDay(scope.subjects, istEpochDay(now));
  if (!subject) return false;
  const dailyId = await getDailyQuestionId({ band: eligibleClassBand(user.studentClass), subject }, istDateKey(now));
  return dailyId === questionId;
}

async function hasPendingChallengeFor(userId: string, questionId: string): Promise<boolean> {
  const pool = getOgcodePostgresPool();
  if (!pool) return false;
  const result = await pool.query(
    `SELECT 1 FROM ogcode_friend_challenges
      WHERE to_user_id = $1 AND question_id = $2 AND status = 'pending'
      LIMIT 1`,
    [userId, questionId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Full rule. A question is open when the scope opens it, or the student has
 * already attempted it (their own history stays readable), or it is today's
 * Question of the Day, or a friend challenged them with it (the sender must
 * have been able to open it — see `ogcode-actions.ts`).
 */
export async function canOpenOgcodeQuestion(
  user: OgcodeAccessUser,
  question: OgcodeAccessQuestion,
  scope: StudentScope,
  context: OgcodeAccessContext,
): Promise<boolean> {
  if (ogcodeQuestionOpenByScope(question, scope)) return true;
  if (context.attemptedBefore) return true;
  try {
    if (await isTodaysDailyQuestion(user, question.id, scope)) return true;
  } catch {
    // fall through: a lookup failure must not open the question
  }
  try {
    if (await hasPendingChallengeFor(user.id, question.id)) return true;
  } catch {
    // same
  }
  return false;
}

/** 403 in the same shape as `throwPremiumRequired`, so clients send the student to /premium. */
export function throwOgcodeQuestionLocked(scope: StudentScope): never {
  const err = new Error(
    scope.gate.anyPremium
      ? "This question is outside your subscription. Unlock its subject to open it."
      : "This question is part of OG Code Premium. Unlock a subject to open it.",
  );
  (err as { status?: number }).status = 403;
  (err as { code?: string }).code = "premium_required";
  throw err;
}

/**
 * The same rule for callers without the legacy store (server actions): the
 * student's history is read from the OG Code progress row.
 */
export async function userCanOpenOgcodeQuestion(
  user: OgcodeAccessUser,
  question: OgcodeAccessQuestion,
): Promise<boolean> {
  const scope = await getStudentScope(user.id, user.role);
  if (ogcodeQuestionOpenByScope(question, scope)) return true;
  let attemptedBefore = false;
  try {
    attemptedBefore = (await getOgcodeQuestionProgress(user.id, question.id)).attempted;
  } catch {
    attemptedBefore = false;
  }
  return canOpenOgcodeQuestion(user, question, scope, { attemptedBefore });
}
