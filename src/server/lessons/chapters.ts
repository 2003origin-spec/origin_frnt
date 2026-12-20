/**
 * Lesson explainer — chapter names for the catalog
 * (allmd/LESSON_EXPLAINER_PLAN.md §4: a lesson is filed under a notes syllabus key).
 */

import { listSyllabusChapters } from '@/lib/notes/syllabus';

let names: Map<string, string> | null = null;

/** The chapter's name from the notes syllabus; the key itself when it is not listed there. */
export function chapterNameFor(syllabusKey: string): string {
  names ??= new Map(listSyllabusChapters().map((chapter) => [chapter.key, chapter.name]));
  return names.get(syllabusKey) ?? syllabusKey;
}
