/**
 * Lesson explainer — the board's handwriting face
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 1 "Design").
 *
 * The same face the notes use, loaded under its own variable so the board's
 * styles do not depend on a note being on the page. Kept out of the player
 * components on purpose: `next/font` only works inside a Next build, and the
 * components are also rendered by plain unit tests.
 */

import { Kalam } from 'next/font/google';

export const lessonHand = Kalam({
  weight: ['400', '700'],
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-lesson-hand',
});
