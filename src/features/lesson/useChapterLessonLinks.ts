'use client';

/**
 * Lesson explainer — which chapters have a lesson
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 2 "Links and upkeep").
 *
 * The AI Explainer lists chapters by name. Where a published lesson exists
 * for a chapter of the same name, its card gets a "Watch the lesson" link.
 * One request per visit, and none at all while lessons are off.
 */

import { useEffect, useState } from 'react';

import { fetchLessons } from './lesson-client';

/** Chapter names are matched without regard to case or spacing. */
export function chapterLinkKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/gu, ' ');
}

/** Chapter key → the first lesson of that chapter the student can open. */
export function useChapterLessonLinks(enabled: boolean): Record<string, string> {
  const [links, setLinks] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    fetchLessons({}, abort.signal)
      .then((lessons) => {
        const next: Record<string, string> = {};
        for (const lesson of lessons) {
          const key = chapterLinkKey(lesson.chapterName);
          if (!lesson.locked && !next[key]) next[key] = `/learn/${lesson.slug}`;
        }
        setLinks(next);
      })
      .catch(() => undefined); // The picker works the same without the links.
    return () => abort.abort();
  }, [enabled]);
  return links;
}
