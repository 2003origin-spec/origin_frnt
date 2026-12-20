'use client';

/**
 * Lesson explainer — the browser's calls to /api/lessons
 * (allmd/LESSON_EXPLAINER_PLAN.md §6). Reads use the session cookie; writes go
 * through `mutateJson`, which adds the CSRF header.
 */

import { mutateJson } from '@/lib/csrf';
import type {
  LessonEventInput,
  LessonLang,
  LessonManifest,
  LessonProgress,
  LessonSummary,
  PracticePick,
  ProgressInput,
} from '@/lib/lesson/lesson-api';

const API = '/api/lessons';

export class LessonApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string
  ) {
    super(detail);
    this.name = 'LessonApiError';
  }
}

async function read<T>(res: Response): Promise<T> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const refusal = (body ?? {}) as { detail?: unknown; code?: unknown };
    throw new LessonApiError(
      res.status,
      typeof refusal.code === 'string' ? refusal.code : 'error',
      typeof refusal.detail === 'string'
        ? refusal.detail
        : 'Something went wrong. Please try again.'
    );
  }
  return body as T;
}

export async function fetchLessons(
  filters: { classLevel?: number; subject?: string } = {},
  signal?: AbortSignal
): Promise<LessonSummary[]> {
  const query = new URLSearchParams();
  if (filters.classLevel) query.set('class', String(filters.classLevel));
  if (filters.subject) query.set('subject', filters.subject);
  const suffix = query.size ? `?${query}` : '';
  const body = await read<{ lessons: LessonSummary[] }>(
    await fetch(`${API}${suffix}`, { credentials: 'include', signal })
  );
  return body.lessons;
}

export async function fetchLessonManifest(
  idOrSlug: string,
  lang: LessonLang = 'en-IN',
  signal?: AbortSignal
): Promise<LessonManifest> {
  return read<LessonManifest>(
    await fetch(`${API}/${encodeURIComponent(idOrSlug)}?lang=${lang}`, {
      credentials: 'include',
      signal,
    })
  );
}

export async function saveLessonProgress(
  lessonId: string,
  input: ProgressInput,
  keepalive = false
): Promise<LessonProgress> {
  const res = await mutateJson(`${API}/${lessonId}/progress`, {
    method: 'PUT',
    body: JSON.stringify(input),
    keepalive,
  });
  return (await read<{ progress: LessonProgress }>(res)).progress;
}

export async function sendLessonEvents(
  lessonId: string,
  versionId: string,
  events: LessonEventInput[]
): Promise<void> {
  if (!events.length) return;
  await read(
    await mutateJson(`${API}/${lessonId}/events`, {
      method: 'POST',
      body: JSON.stringify({ versionId, events }),
    })
  );
}

export async function fetchLessonPractice(
  lessonId: string,
  signal?: AbortSignal
): Promise<PracticePick[]> {
  return (
    await read<{ picks: PracticePick[] }>(
      await fetch(`${API}/${lessonId}/practice`, { credentials: 'include', signal })
    )
  ).picks;
}
