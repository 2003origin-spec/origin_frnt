/**
 * Lesson explainer — practice after a lesson
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 2 "End of lesson").
 *
 * Five questions from the lesson's bank chapters: past-year questions first,
 * none the student has already finished, and easier ones when their latest
 * answer to a concept check was wrong. The draw is seeded by student and
 * lesson, so the list is the same each time they come back to it.
 *
 * It follows the same premium rule as OGCode: when premium gating applies,
 * only subjects the student owns are drawn from.
 */

import type { PracticePick } from '@/lib/lesson/lesson-api';
import { getStudentGate } from '@/server/entitlements';
import { isOgcodeCatalogAvailable, sampleOgcodeCatalogQuestionIds } from '@/server/ogcode-catalog';
import { listOgcodeFinishedQuestionIds } from '@/server/ogcode-progress';

import { hasMissedCheck, type LessonRow } from './store';

export const PRACTICE_PICKS = 5;
const EASIER = ['easy', 'medium'];

export async function pickPractice(
  userId: string,
  role: string,
  lesson: Pick<LessonRow, 'id' | 'bank_chapters'>
): Promise<PracticePick[]> {
  if (!lesson.bank_chapters.length || !isOgcodeCatalogAvailable()) return [];
  const gate = await getStudentGate(userId, role);
  if (gate.enforced && gate.subjects.length === 0) return [];

  const [finished, missed] = await Promise.all([
    listOgcodeFinishedQuestionIds(userId).catch(() => [] as string[]),
    hasMissedCheck(userId, lesson.id).catch(() => false),
  ]);
  const base = {
    chapters: lesson.bank_chapters,
    subjects: gate.enforced ? gate.subjects : null,
    seed: `${userId}:${lesson.id}`,
  };

  const picks: PracticePick[] = [];
  const taken = new Set(finished);
  const draw = async (pyqOnly: boolean, difficulties: string[] | null) => {
    if (picks.length >= PRACTICE_PICKS) return;
    const rows = await sampleOgcodeCatalogQuestionIds({
      ...base,
      pyqOnly,
      difficulties,
      excludeIds: [...taken],
      limit: PRACTICE_PICKS - picks.length,
    });
    for (const row of rows) {
      taken.add(row.id);
      picks.push({
        id: row.id,
        subject: row.subject,
        chapter: row.chapter,
        difficulty: row.difficulty,
        questionType: row.questionType,
        pyq: pyqOnly,
      });
    }
  };

  // Past-year questions first; after a missed check, the easier ones first.
  if (missed) {
    await draw(true, EASIER);
    await draw(false, EASIER);
  }
  await draw(true, null);
  await draw(false, null);
  return picks;
}
