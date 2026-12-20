/**
 * Lesson explainer — what the lessons API sends and accepts
 * (allmd/LESSON_EXPLAINER_PLAN.md §5, §6).
 *
 * Shared by the server handlers (src/server/lessons/) and the pages, so the
 * shapes cannot drift. The limits here are the same numbers the `lessons`
 * tables check; tests/lessons/lessons-schema.test.ts pins the two together.
 * Pure: no database, no fetch.
 */

import { LESSON_LANGS, LESSON_SUBJECTS, type BoardScript } from './board-script';
import type { SceneTiming } from './timeline';

export const LESSON_TITLE_MAX = 120;
export const LESSON_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Paths under /learn that are pages, not lessons: no lesson may take these slugs. */
export const RESERVED_LESSON_SLUGS: readonly string[] = ['ask', 'dev'];
export function isReservedLessonSlug(slug: string): boolean {
  return RESERVED_LESSON_SLUGS.includes(slug);
}
export const LESSON_ACCESS = ['free', 'premium'] as const;
export const LESSON_STATUSES = ['draft', 'published', 'retired'] as const;
export const LESSON_VERSION_STATUSES = [
  'draft',
  'review',
  'approved',
  'published',
  'superseded',
  'rejected',
] as const;
export const LESSON_EVENT_KINDS = ['gate_answer', 'doubt', 'complete', 'feedback'] as const;
/** The kinds a browser may report. `doubt` rows are written by the server. */
export const CLIENT_EVENT_KINDS = ['gate_answer', 'complete', 'feedback'] as const;
export const LESSON_REVIEW_KINDS = ['comment', 'flag', 'edit', 'regen'] as const;
export const LESSON_REVIEW_STATUSES = ['open', 'resolved'] as const;
export const LESSON_COMMENT_MAX = 2000;
export const LESSON_FEEDBACK_MAX = 500;

/** A student's signed narration links last this long (as Study Music's do). */
export const LESSON_AUDIO_LINK_SECONDS = 3600;
/** An admin preview's links. The review desk renews them every few minutes while a version is open. */
export const LESSON_PREVIEW_LINK_SECONDS = 900;
export const LESSON_EVENTS_PER_REQUEST = 20;
/** No lesson position is ever further than this (a 30-minute lesson with room to spare). */
export const LESSON_MAX_POSITION_MS = 60 * 60 * 1000;

export type LessonLang = (typeof LESSON_LANGS)[number];
export type LessonSubject = (typeof LESSON_SUBJECTS)[number];
export type LessonAccess = (typeof LESSON_ACCESS)[number];
export type LessonStatus = (typeof LESSON_STATUSES)[number];
export type LessonVersionStatus = (typeof LESSON_VERSION_STATUSES)[number];
export type LessonEventKind = (typeof LESSON_EVENT_KINDS)[number];
export type LessonReviewKind = (typeof LESSON_REVIEW_KINDS)[number];

export type LessonProgress = {
  lang: LessonLang;
  sceneId: string | null;
  tMs: number;
  furthestMs: number;
  completed: boolean;
};

/** One card in the catalog. */
export type LessonSummary = {
  id: string;
  slug: string;
  title: string;
  classLevel: number;
  subject: LessonSubject;
  syllabusKey: string;
  /** The chapter's name from the notes syllabus, or the key when it is not listed. */
  chapterName: string;
  examTags: string[];
  access: LessonAccess;
  /** True when this student cannot open it (a premium lesson, no premium). */
  locked: boolean;
  durationMs: number;
  langs: LessonLang[];
  progress: LessonProgress | null;
};

/** Everything the player needs for one lesson. */
export type LessonManifest = {
  lesson: Omit<LessonSummary, 'progress' | 'locked' | 'langs'>;
  version: { id: string; version: number; lang: LessonLang; durationMs: number };
  availableLangs?: LessonLang[];
  script: BoardScript;
  /** Scene id → real narration timings. A scene without them plays on estimates. */
  timings: Record<string, SceneTiming>;
  /** Scene id → signed narration link. Empty for a lesson with no audio yet. */
  audio: Record<string, string>;
  /** When the links in `audio` stop working (ISO), or null when there are none. */
  audioExpiresAt: string | null;
  progress: LessonProgress | null;
};

export type PracticePick = {
  id: string;
  subject: string;
  chapter: string;
  difficulty: string;
  questionType: string;
  /** A past-year question. */
  pyq: boolean;
};

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const SCENE_ID = /^[a-z][a-z0-9_]{0,31}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function isLessonUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function isLessonLang(value: unknown): value is LessonLang {
  return typeof value === 'string' && (LESSON_LANGS as readonly string[]).includes(value);
}

function isPosition(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= LESSON_MAX_POSITION_MS
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export type ProgressInput = {
  versionId: string;
  lang: LessonLang;
  sceneId: string;
  tMs: number;
  furthestMs: number;
  completed: boolean;
};

/** `PUT /api/lessons/:id/progress` body. */
export function parseProgressInput(body: unknown): Parsed<ProgressInput> {
  if (!isRecord(body)) return { ok: false, error: 'Send a JSON object.' };
  if (!isLessonUuid(body.versionId)) return { ok: false, error: 'versionId is not valid.' };
  if (!isLessonLang(body.lang)) return { ok: false, error: 'lang is not valid.' };
  if (typeof body.sceneId !== 'string' || !SCENE_ID.test(body.sceneId))
    return { ok: false, error: 'sceneId is not valid.' };
  if (!isPosition(body.tMs)) return { ok: false, error: 'tMs is not valid.' };
  if (!isPosition(body.furthestMs)) return { ok: false, error: 'furthestMs is not valid.' };
  if (body.completed !== undefined && typeof body.completed !== 'boolean')
    return { ok: false, error: 'completed is not valid.' };
  return {
    ok: true,
    value: {
      versionId: body.versionId,
      lang: body.lang,
      sceneId: body.sceneId,
      tMs: body.tMs,
      furthestMs: body.furthestMs,
      completed: body.completed === true,
    },
  };
}

export type LessonEventInput =
  | {
      id: string;
      kind: 'gate_answer';
      sceneId: string;
      payload: { correct: boolean; attempts: number };
    }
  | { id: string; kind: 'complete'; sceneId: null; payload: { right: number; total: number } }
  | {
      id: string;
      kind: 'feedback';
      sceneId: string | null;
      payload: { rating: number; text: string };
    };

export type EventsInput = { versionId: string; events: LessonEventInput[] };

function parseEvent(raw: unknown): Parsed<LessonEventInput> {
  if (!isRecord(raw)) return { ok: false, error: 'Each event is a JSON object.' };
  if (!isLessonUuid(raw.id)) return { ok: false, error: 'An event id is not valid.' };
  const payload = isRecord(raw.payload) ? raw.payload : {};
  const sceneId =
    typeof raw.sceneId === 'string' && SCENE_ID.test(raw.sceneId) ? raw.sceneId : null;
  const count = (value: unknown, max: number) =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

  if (raw.kind === 'gate_answer') {
    if (!sceneId) return { ok: false, error: 'A gate answer needs its sceneId.' };
    if (
      typeof payload.correct !== 'boolean' ||
      !count(payload.attempts, 10) ||
      payload.attempts === 0
    ) {
      return { ok: false, error: 'A gate answer needs correct and attempts.' };
    }
    return {
      ok: true,
      value: {
        id: raw.id,
        kind: 'gate_answer',
        sceneId,
        payload: { correct: payload.correct, attempts: payload.attempts as number },
      },
    };
  }
  if (raw.kind === 'complete') {
    if (
      !count(payload.right, 50) ||
      !count(payload.total, 50) ||
      (payload.right as number) > (payload.total as number)
    ) {
      return { ok: false, error: 'A completion needs right and total.' };
    }
    return {
      ok: true,
      value: {
        id: raw.id,
        kind: 'complete',
        sceneId: null,
        payload: { right: payload.right as number, total: payload.total as number },
      },
    };
  }
  if (raw.kind === 'feedback') {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!count(payload.rating, 5) || payload.rating === 0 || text.length > LESSON_FEEDBACK_MAX) {
      return { ok: false, error: 'Feedback needs a rating from 1 to 5.' };
    }
    return {
      ok: true,
      value: {
        id: raw.id,
        kind: 'feedback',
        sceneId,
        payload: { rating: payload.rating as number, text },
      },
    };
  }
  return { ok: false, error: 'An event kind is not valid.' };
}

/** `POST /api/lessons/:id/events` body. */
export function parseEventsInput(body: unknown): Parsed<EventsInput> {
  if (!isRecord(body)) return { ok: false, error: 'Send a JSON object.' };
  if (!isLessonUuid(body.versionId)) return { ok: false, error: 'versionId is not valid.' };
  if (!Array.isArray(body.events) || body.events.length === 0)
    return { ok: false, error: 'Send at least one event.' };
  if (body.events.length > LESSON_EVENTS_PER_REQUEST)
    return { ok: false, error: `Send at most ${LESSON_EVENTS_PER_REQUEST} events at a time.` };
  const events: LessonEventInput[] = [];
  for (const raw of body.events) {
    const parsed = parseEvent(raw);
    if (!parsed.ok) return parsed;
    events.push(parsed.value);
  }
  return { ok: true, value: { versionId: body.versionId, events } };
}

/** Where a version's narration lives in the private bucket. */
export function lessonAudioPrefix(lessonId: string, version: number, lang: LessonLang): string {
  return `lessons/${lessonId}/v${version}/${lang}/audio/`;
}

/** One file per scene: MP3 from Google TTS, or M4A prepared by hand. */
export const LESSON_AUDIO_EXTENSIONS = ['mp3', 'm4a'] as const;
const AUDIO_FILE = /^[a-z][a-z0-9_]{0,31}\.(?:mp3|m4a)$/u;

/** True when `key` is a scene's narration under this version's own prefix. */
export function isLessonAudioKey(key: unknown, prefix: string): key is string {
  return (
    typeof key === 'string' && key.startsWith(prefix) && AUDIO_FILE.test(key.slice(prefix.length))
  );
}

/** "7 min", "45 s": a lesson's length for a card. */
export function formatLessonLength(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 90) return `${seconds} s`;
  return `${Math.round(seconds / 60)} min`;
}
