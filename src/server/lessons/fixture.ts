/**
 * Lesson explainer — the Phase 1 fixture lesson for /learn/dev
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1).
 *
 * Reads the hand-written lesson that the unit tests also use, and runs the
 * same checks a published lesson must pass. Never used in production: the
 * page only reaches this outside it, and Phase 2 replaces it with the
 * `lessons` tables.
 */

import type { BoardScript } from '@/lib/lesson/board-script';
import { parseBoardScript } from '@/lib/lesson/board-script-check';

export async function loadFixtureLesson(): Promise<BoardScript | null> {
  try {
    // A module import, not a file read: a path built at run time makes the build trace the
    // whole project into the server output. Loaded lazily, so only /learn/dev pulls it in.
    const raw: unknown = (
      await import('@/lib/lesson/schema/fixtures/projectile-two-motions.en.json')
    ).default;
    const parsed = parseBoardScript(raw, 'lesson');
    if (!parsed.ok) {
      console.error('[lessons] the fixture lesson failed its checks:', parsed.issues.slice(0, 5));
      return null;
    }
    return parsed.script;
  } catch (error) {
    console.error(
      '[lessons] could not read the fixture lesson:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}
