export const dynamic = 'force-dynamic';

import { LessonsConsole } from '@/components/admin/lessons/LessonsConsole';
import { lessonHand } from '@/features/lesson/lesson-font';

/**
 * /admin/lessons — the lesson explainer's review desk: import a Board Script,
 * watch it in the real player, comment on a beat, approve, publish, retire
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 2). The admin layout already
 * requires the admin role; every data call goes through /api/admin/lessons/*,
 * which checks it again. Not behind the `lessons` flag, so lessons can be
 * prepared and reviewed while students can't see anything yet.
 */
export default function AdminLessonsPage() {
  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Lessons</h1>
        <p className="text-muted-foreground mt-1 text-sm">
          Narrated lessons that write on a board. A lesson reaches students only after a version has
          been reviewed, approved and published here.
        </p>
      </div>
      <LessonsConsole fontClassName={lessonHand.variable} />
    </div>
  );
}
