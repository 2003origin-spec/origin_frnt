/**
 * Lesson explainer — what a live board answer is told
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4 "Context").
 *
 * The browser sends only ids and a moment: a lesson version, a scene and a
 * time, or a bank question id. Everything the model reads is built here from
 * stored data, with the player's own reducer, so a client cannot invent what
 * was on the board, and cannot unlock a bank answer before trying the question.
 *
 * Two inputs:
 *   doubt  { versionId, sceneId, tMs, question, speech? }
 *   ask    { mode: 'teach' | 'solve', question, questionId?, sessionId?, lang?, speech? }
 * The result is the body of origin-ai's POST /api/v1/explain/stream.
 */

import { z } from 'zod';

import { LESSON_LANGS, findScene, idSchema, type BoardScript } from '@/lib/lesson/board-script';
import { boardAt, describeBoard } from '@/lib/lesson/board-state';
import { buildSceneTimeline } from '@/lib/lesson/timeline';
import { getStudentGate } from '@/server/entitlements';
import { getOgcodePostgresPool } from '@/server/postgres';

import { chapterNameFor } from './chapters';
import { LessonError, findLesson, findVersion, lessonsDb } from './store';

export const EXPLAIN_QUESTION_MAX = 1000;
/** How much of the lesson's narration, before the doubt, the model hears. */
export const NARRATION_WINDOW_MS = 60_000;
const BOARD_ITEMS_MAX = 40;

const questionText = z.string().trim().min(1).max(EXPLAIN_QUESTION_MAX);

export const doubtInputSchema = z
  .object({
    versionId: z.string().uuid(),
    sceneId: idSchema,
    tMs: z.number().int().min(0).max(3_600_000),
    question: questionText,
    speech: z.boolean().optional(),
  })
  .strict();
export type DoubtInput = z.infer<typeof doubtInputSchema>;

export const askInputSchema = z
  .object({
    mode: z.enum(['teach', 'solve']),
    question: questionText,
    questionId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/u)
      .optional(),
    sessionId: z.string().uuid().optional(),
    lang: z.enum(LESSON_LANGS).optional(),
    speech: z.boolean().optional(),
  })
  .strict();
export type AskInput = z.infer<typeof askInputSchema>;

export type ExplainPayload = {
  mode: 'doubt' | 'teach' | 'solve';
  question: string;
  lang: (typeof LESSON_LANGS)[number];
  speech: boolean;
  sessionId?: string;
  revealAnswer: boolean;
  context: {
    lesson?: {
      versionId: string;
      sceneId: string;
      tMs: number;
      title: string;
      classLevel: number;
      subject: string;
      chapterName: string;
      sceneTitle: string;
      board: Array<{ kind: string; text: string }>;
      narration: string;
    };
    question?: {
      id: string;
      text: string;
      options: string[];
      answer: string | null;
      solution: string | null;
      subject: string;
      chapter: string;
      concept: string;
    };
  };
};

type Caller = { userId: string; role: string };

/** A version a student may ask about: published, or the one they were still watching when it was replaced. */
const ASKABLE = new Set(['published', 'superseded']);

export async function buildDoubtPayload(
  caller: Caller,
  input: DoubtInput
): Promise<ExplainPayload> {
  const version = await findVersion(input.versionId);
  if (!version || !ASKABLE.has(version.status))
    throw new LessonError(404, 'not_found', 'Lesson not found.');
  const lesson = await findLesson(version.lesson_id);
  if (!lesson || lesson.status !== 'published')
    throw new LessonError(404, 'not_found', 'Lesson not found.');
  if (lesson.access === 'premium') {
    const gate = await getStudentGate(caller.userId, caller.role);
    if (gate.enforced && !gate.anyPremium)
      throw new LessonError(403, 'premium_required', 'This lesson is part of Premium.');
  }
  const script = version.board_script as BoardScript;
  const scene = findScene(script, input.sceneId);
  if (!scene) throw new LessonError(400, 'invalid_scene', 'That part of the lesson was not found.');

  const timeline = buildSceneTimeline(scene, version.timings?.[scene.id] ?? {});
  const tMs = Math.min(input.tMs, timeline.durationMs);
  const board = describeBoard(boardAt(timeline, tMs))
    .slice(0, BOARD_ITEMS_MAX)
    .map((item) => ({ kind: item.kind, text: item.text.slice(0, 400) }));
  const narration = timeline.beats
    .filter((beat) => beat.startMs <= tMs && beat.endMs >= tMs - NARRATION_WINDOW_MS)
    .map((beat) => beat.text)
    .join(' ')
    .slice(-4000);

  await recordDoubt(caller.userId, lesson.id, version.id, scene.id, tMs);
  return {
    mode: 'doubt',
    question: input.question,
    lang: version.lang,
    speech: input.speech ?? true,
    revealAnswer: true,
    context: {
      lesson: {
        versionId: version.id,
        sceneId: scene.id,
        tMs,
        title: lesson.title,
        classLevel: lesson.class_level,
        subject: lesson.subject,
        chapterName: chapterNameFor(lesson.syllabus_key),
        sceneTitle: scene.title ?? '',
        board,
        narration,
      },
    },
  };
}

/**
 * Where in the lesson students ask (for the review desk and analytics). The question text is
 * not stored here; origin-ai keeps it with the answer. Best effort: a failed write never
 * stops the answer.
 */
async function recordDoubt(
  userId: string,
  lessonId: string,
  versionId: string,
  sceneId: string,
  tMs: number
): Promise<void> {
  try {
    const db = await lessonsDb();
    await db.query(
      `INSERT INTO lessons.events (id, user_id, lesson_id, version_id, scene_id, kind, payload)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, 'doubt', $5::jsonb)`,
      [userId, lessonId, versionId, sceneId, JSON.stringify({ tMs })]
    );
  } catch (error) {
    console.warn(
      '[lessons] could not record a doubt',
      error instanceof Error ? error.message : error
    );
  }
}

type BankRow = {
  id: string;
  text: string;
  options: unknown;
  answer_text: string | null;
  correct_option: number | null;
  explanation: string;
  subject: string;
  chapter: string;
  concept: string;
};

function optionText(option: unknown): string | null {
  if (typeof option === 'string') return option;
  if (option && typeof option === 'object') {
    const value =
      (option as { text?: unknown; label?: unknown }).text ?? (option as { label?: unknown }).label;
    if (typeof value === 'string') return value;
  }
  return null;
}

function answerOf(row: BankRow, options: string[]): string | null {
  if (row.answer_text) return row.answer_text;
  if (row.correct_option !== null && options[row.correct_option] !== undefined) {
    return `(${String.fromCharCode(65 + row.correct_option)}) ${options[row.correct_option]}`;
  }
  return null;
}

/** True once the student has tried the question (or already took the answer). */
export async function hasAttempted(userId: string, questionId: string): Promise<boolean> {
  const pool = getOgcodePostgresPool();
  if (!pool) return false;
  try {
    const { rows } = await pool.query<{ tried: boolean }>(
      `SELECT (attempted OR total_attempts > 0 OR answer_revealed) AS tried
         FROM ogcode_question_progress WHERE user_id = $1 AND question_id = $2`,
      [userId, questionId]
    );
    return Boolean(rows[0]?.tried);
  } catch {
    return false;
  }
}

export async function buildAskPayload(caller: Caller, input: AskInput): Promise<ExplainPayload> {
  const payload: ExplainPayload = {
    mode: input.mode,
    question: input.question,
    lang: input.lang ?? 'en-IN',
    speech: input.speech ?? true,
    revealAnswer: true,
    context: {},
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
  };
  if (!input.questionId) return payload;

  const pool = getOgcodePostgresPool();
  if (!pool)
    throw new LessonError(503, 'bank_unavailable', 'Questions are not available right now.');
  const { rows } = await pool.query<BankRow>(
    `SELECT id, text, options, answer_text, correct_option, explanation, subject, chapter, concept
       FROM ogcode_questions WHERE id = $1`,
    [input.questionId]
  );
  const row = rows[0];
  if (!row) throw new LessonError(404, 'question_not_found', 'Question not found.');

  const tried = await hasAttempted(caller.userId, row.id);
  if (input.mode === 'solve' && !tried) {
    throw new LessonError(
      403,
      'attempt_first',
      'Try the question first. Quick solve opens after an attempt; Teach me can guide you now.'
    );
  }
  const options = Array.isArray(row.options)
    ? row.options
        .map(optionText)
        .filter((o): o is string => Boolean(o))
        .slice(0, 8)
    : [];
  payload.revealAnswer = tried;
  payload.context.question = {
    id: row.id,
    text: row.text.slice(0, 8000),
    options: options.map((o) => o.slice(0, 1000)),
    // Before an attempt the model is not given the answer at all, so it cannot let it slip.
    answer: tried ? (answerOf(row, options)?.slice(0, 1000) ?? null) : null,
    solution: tried ? row.explanation.slice(0, 8000) : null,
    subject: row.subject,
    chapter: row.chapter,
    concept: row.concept,
  };
  return payload;
}

/** What Ask mode shows of a bank question before anything is asked: never its answer. */
export type BankPreview = {
  id: string;
  text: string;
  subject: string;
  chapter: string;
  attempted: boolean;
};

export async function loadBankPreview(
  userId: string,
  questionId: string
): Promise<BankPreview | null> {
  const pool = getOgcodePostgresPool();
  if (!pool) return null;
  try {
    const { rows } = await pool.query<{
      id: string;
      text: string;
      subject: string;
      chapter: string;
    }>(`SELECT id, text, subject, chapter FROM ogcode_questions WHERE id = $1`, [questionId]);
    const row = rows[0];
    if (!row) return null;
    return { ...row, text: row.text.slice(0, 4000), attempted: await hasAttempted(userId, row.id) };
  } catch {
    return null;
  }
}
