'use client';

/**
 * Lesson explainer — the catalog at /learn
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 2).
 *
 * Published lessons grouped by class, subject and chapter, with this
 * student's progress on each card. Filtering is done here: the list is small.
 */

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Lock, PenLine, PlayCircle } from 'lucide-react';

import { LessonApiError, fetchLessons } from '@/features/lesson/lesson-client';
import { LESSON_SUBJECTS } from '@/lib/lesson/board-script';
import {
  formatLessonLength,
  type LessonSubject,
  type LessonSummary,
} from '@/lib/lesson/lesson-api';
import { cn } from '@/lib/utils';

const SUBJECT_LABEL: Record<LessonSubject, string> = {
  physics: 'Physics',
  chemistry: 'Chemistry',
  mathematics: 'Maths',
  biology: 'Biology',
};

type Load =
  | { kind: 'loading' }
  | { kind: 'ready'; lessons: LessonSummary[] }
  | { kind: 'error'; detail: string };

const CHIP =
  'inline-flex min-h-12 items-center rounded-full border px-4 text-base font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

/** What the card's action line says, from the student's progress. */
export function lessonCardStatus(
  lesson: Pick<LessonSummary, 'locked' | 'progress' | 'durationMs'>
): string {
  if (lesson.locked) return 'Premium';
  if (lesson.progress?.completed) return 'Completed';
  if (lesson.progress && lesson.progress.furthestMs > 0 && lesson.durationMs > 0) {
    const percent = Math.min(
      99,
      Math.max(1, Math.round((lesson.progress.furthestMs / lesson.durationMs) * 100))
    );
    return `Continue · ${percent}% watched`;
  }
  return formatLessonLength(lesson.durationMs);
}

/** Lessons grouped for the page: class, then subject, then chapter, in the order the server sent them. */
export function groupLessons(
  lessons: readonly LessonSummary[]
): Array<{
  key: string;
  heading: string;
  chapters: Array<{ name: string; lessons: LessonSummary[] }>;
}> {
  const groups = new Map<
    string,
    { key: string; heading: string; chapters: Map<string, LessonSummary[]> }
  >();
  for (const lesson of lessons) {
    const key = `${lesson.classLevel}:${lesson.subject}`;
    const group = groups.get(key) ?? {
      key,
      heading: `Class ${lesson.classLevel} · ${SUBJECT_LABEL[lesson.subject]}`,
      chapters: new Map(),
    };
    groups.set(key, group);
    group.chapters.set(lesson.chapterName, [
      ...(group.chapters.get(lesson.chapterName) ?? []),
      lesson,
    ]);
  }
  return [...groups.values()].map((group) => ({
    key: group.key,
    heading: group.heading,
    chapters: [...group.chapters.entries()].map(([name, list]) => ({ name, lessons: list })),
  }));
}

export function LessonCatalog({ askEnabled = false }: { askEnabled?: boolean }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [classLevel, setClassLevel] = useState<number | null>(null);
  const [subject, setSubject] = useState<LessonSubject | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    fetchLessons({}, abort.signal)
      .then((lessons) => setLoad({ kind: 'ready', lessons }))
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        setLoad({
          kind: 'error',
          detail:
            error instanceof LessonApiError && error.status === 403
              ? 'Lessons are for student accounts. Admins can preview them in Admin, under Lessons.'
              : error instanceof LessonApiError
                ? error.message
                : 'Could not load lessons. Check your connection and try again.',
        });
      });
    return () => abort.abort();
  }, []);

  const all = load.kind === 'ready' ? load.lessons : null;
  const classes = useMemo(
    () => [...new Set((all ?? []).map((l) => l.classLevel))].sort((a, b) => a - b),
    [all]
  );
  const subjects = useMemo(
    () => LESSON_SUBJECTS.filter((s) => (all ?? []).some((l) => l.subject === s)),
    [all]
  );
  const groups = useMemo(
    () =>
      groupLessons(
        (all ?? []).filter(
          (l) =>
            (classLevel === null || l.classLevel === classLevel) &&
            (subject === null || l.subject === subject)
        )
      ),
    [all, classLevel, subject]
  );

  return (
    <div className="mx-auto w-full max-w-5xl px-3 py-4 sm:px-6 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-display text-3xl leading-tight font-bold">Lessons</h1>
          <p className="text-muted-foreground mt-1 text-base">
            Short lessons written out on a board, with quick checks as you go.
          </p>
        </div>
        {/* Ask mode, once TEACHER_LAUNCH_LESSON_ASK is on (decided on the server). */}
        {askEnabled && (
          <Link
            href="/learn/ask"
            className="bg-primary text-primary-foreground hover:bg-primary/90 focus-visible:ring-primary inline-flex min-h-12 items-center gap-2 rounded-full px-5 text-base font-semibold transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            <PenLine className="size-4" aria-hidden="true" />
            Explain on board
          </Link>
        )}
      </div>

      {load.kind === 'loading' && (
        <p className="text-muted-foreground mt-8 text-base" role="status">
          Loading lessons…
        </p>
      )}
      {load.kind === 'error' && (
        <p className="bg-surface-1 mt-8 rounded-[18px] p-5 text-base" role="alert">
          {load.detail}
        </p>
      )}
      {all && all.length === 0 && (
        <p className="bg-surface-1 text-muted-foreground mt-8 rounded-[18px] p-5 text-base">
          No lessons yet. New ones are on the way.
        </p>
      )}

      {all && all.length > 0 && (
        <>
          {(classes.length > 1 || subjects.length > 1) && (
            <div className="mt-5 flex flex-wrap gap-2" role="group" aria-label="Filter lessons">
              {classes.length > 1 &&
                classes.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={classLevel === value}
                    onClick={() => setClassLevel(classLevel === value ? null : value)}
                    className={cn(
                      CHIP,
                      classLevel === value
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-surface-1 hover:border-primary'
                    )}
                  >
                    Class {value}
                  </button>
                ))}
              {subjects.length > 1 &&
                subjects.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={subject === value}
                    onClick={() => setSubject(subject === value ? null : value)}
                    className={cn(
                      CHIP,
                      subject === value
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-surface-1 hover:border-primary'
                    )}
                  >
                    {SUBJECT_LABEL[value]}
                  </button>
                ))}
            </div>
          )}

          {groups.length === 0 && (
            <p className="text-muted-foreground mt-8 text-base">No lessons match these filters.</p>
          )}

          {groups.map((group) => (
            <section key={group.key} className="mt-8" aria-label={group.heading}>
              <h2 className="text-xl font-semibold">{group.heading}</h2>
              {group.chapters.map((chapter) => (
                <div key={chapter.name} className="mt-4">
                  <h3 className="text-muted-foreground text-base font-medium">{chapter.name}</h3>
                  <ul className="mt-2 grid gap-3 sm:grid-cols-2">
                    {chapter.lessons.map((lesson) => (
                      <li key={lesson.id}>
                        <LessonCard lesson={lesson} />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </>
      )}
    </div>
  );
}

function LessonCard({ lesson }: { lesson: LessonSummary }) {
  const Icon = lesson.locked ? Lock : lesson.progress?.completed ? CheckCircle2 : PlayCircle;
  return (
    <Link
      href={lesson.locked ? '/premium' : `/learn/${lesson.slug}`}
      className="bg-surface-1 hover:bg-surface-2 focus-visible:ring-primary flex min-h-20 items-center gap-4 rounded-[18px] p-4 transition-colors focus-visible:ring-2 focus-visible:outline-none"
    >
      <Icon
        className={cn(
          'size-8 shrink-0',
          lesson.progress?.completed && !lesson.locked ? 'text-success' : 'text-primary'
        )}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-base leading-snug font-semibold">{lesson.title}</span>
        <span className="text-muted-foreground mt-0.5 block text-sm">
          {lessonCardStatus(lesson)}
        </span>
      </span>
    </Link>
  );
}
