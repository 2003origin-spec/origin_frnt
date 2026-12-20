/**
 * Lesson explainer — rows and queries on the `lessons` schema
 * (allmd/LESSON_EXPLAINER_PLAN.md §5).
 *
 * Every query goes through `lessonsDb()`, which ensures the schema first.
 * Student reads are always scoped to the signed-in user; nothing here takes a
 * bucket or an object key from a caller.
 */

import { randomUUID } from 'node:crypto';

import type { BoardScript } from '@/lib/lesson/board-script';
import type { ScriptIssue } from '@/lib/lesson/board-script-check';
import {
  lessonAudioPrefix,
  type EventsInput,
  type LessonAccess,
  type LessonLang,
  type LessonProgress,
  type LessonReviewKind,
  type LessonStatus,
  type LessonSubject,
  type LessonVersionStatus,
  type ProgressInput,
} from '@/lib/lesson/lesson-api';
import type { SceneTiming } from '@/lib/lesson/timeline';
import { getUserPostgresPool } from '@/server/user-postgres';

import { ensureLessonsSchema } from './schema';

export class LessonError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    /** Extra fields for the response body (for example a script's issues). */
    readonly extra?: Record<string, unknown>
  ) {
    super(detail);
    this.name = 'LessonError';
  }
}

export function lessonsPool() {
  const p = getUserPostgresPool();
  if (!p)
    throw new LessonError(503, 'db_unavailable', 'Lessons need the database. Try again later.');
  return p;
}

/** Ensure the schema, then the pool. */
export async function lessonsDb() {
  const p = lessonsPool();
  await ensureLessonsSchema();
  return p;
}

type Stamp = Date | string | null;
const iso = (value: Stamp): string | null =>
  value === null
    ? null
    : value instanceof Date
      ? value.toISOString()
      : new Date(value).toISOString();

export type LessonRow = {
  id: string;
  slug: string;
  title: string;
  class_level: number;
  subject: LessonSubject;
  syllabus_key: string;
  bank_chapters: string[];
  concepts: string[];
  exam_tags: string[];
  access: LessonAccess;
  status: LessonStatus;
  sort_order: number;
  created_by: string | null;
  created_at: Stamp;
  updated_at: Stamp;
  published_at: Stamp;
};

export const LESSON_COLUMNS = `id, slug, title, class_level, subject, syllabus_key, bank_chapters, concepts, exam_tags,
  access, status, sort_order, created_by, created_at, updated_at, published_at`;

/** A stored narration file: the key is always under the version's own prefix. */
export type StoredSceneAudio = { key: string; bytes?: number };

export type VersionRow = {
  id: string;
  lesson_id: string;
  lang: LessonLang;
  version: number;
  base_version_id: string | null;
  status: LessonVersionStatus;
  board_script: BoardScript;
  timings: Record<string, SceneTiming>;
  validation: ScriptIssue[];
  audio: Record<string, StoredSceneAudio>;
  audio_prefix: string;
  duration_ms: number;
  created_by: string | null;
  approved_by: string | null;
  approved_at: Stamp;
  published_at: Stamp;
  created_at: Stamp;
  updated_at: Stamp;
};

const VERSION_META_COLUMNS = `id, lesson_id, lang, version, base_version_id, status, validation, audio, audio_prefix, duration_ms,
  created_by, approved_by, approved_at, published_at, created_at, updated_at`;
export const VERSION_COLUMNS = `${VERSION_META_COLUMNS}, board_script, timings`;

export type VersionMeta = Omit<VersionRow, 'board_script' | 'timings'>;

export type ReviewRow = {
  id: string;
  version_id: string;
  scene_id: string | null;
  beat_id: string | null;
  reviewer_id: string | null;
  kind: LessonReviewKind;
  comment: string;
  status: 'open' | 'resolved';
  created_at: Stamp;
  resolved_at: Stamp;
};

type ProgressRow = {
  lesson_id: string;
  lang: LessonLang;
  last_scene_id: string | null;
  last_t_ms: number;
  furthest_ms: number;
  completed_at: Stamp;
};

function toProgress(row: ProgressRow | undefined): LessonProgress | null {
  if (!row) return null;
  return {
    lang: row.lang,
    sceneId: row.last_scene_id,
    tMs: row.last_t_ms,
    furthestMs: row.furthest_ms,
    completed: row.completed_at !== null,
  };
}

// ─── Student reads ──────────────────────────────────────────────────────────

export type PublishedLesson = LessonRow & {
  duration_ms: number;
  langs: LessonLang[];
  progress: LessonProgress | null;
};

export type LessonFilters = { classLevel?: number; subject?: LessonSubject; syllabusKey?: string };

/** Published lessons that have a published version, with this student's progress. */
export async function listPublishedLessons(
  userId: string,
  filters: LessonFilters = {}
): Promise<PublishedLesson[]> {
  const db = await lessonsDb();
  const values: unknown[] = [userId];
  const where: string[] = [`l.status = 'published'`];
  if (filters.classLevel !== undefined) {
    values.push(filters.classLevel);
    where.push(`l.class_level = $${values.length}`);
  }
  if (filters.subject) {
    values.push(filters.subject);
    where.push(`l.subject = $${values.length}`);
  }
  if (filters.syllabusKey) {
    values.push(filters.syllabusKey);
    where.push(`l.syllabus_key = $${values.length}`);
  }
  const { rows } = await db.query<
    LessonRow & ProgressRow & { duration_ms: number; langs: LessonLang[]; has_progress: boolean }
  >(
    `SELECT ${LESSON_COLUMNS.split(',')
      .map((c) => `l.${c.trim()}`)
      .join(', ')},
            v.duration_ms, v.langs,
            p.lesson_id IS NOT NULL AS has_progress, p.lang, p.last_scene_id, p.last_t_ms, p.furthest_ms, p.completed_at
       FROM lessons.lessons l
       JOIN LATERAL (
              SELECT COALESCE(max(duration_ms) FILTER (WHERE lang = 'en-IN'), max(duration_ms)) AS duration_ms,
                     array_agg(lang ORDER BY lang) AS langs
                FROM lessons.lesson_versions
               WHERE lesson_id = l.id AND status = 'published'
            ) v ON v.langs IS NOT NULL
       LEFT JOIN lessons.progress p ON p.lesson_id = l.id AND p.user_id = $1
      WHERE ${where.join(' AND ')}
      ORDER BY l.class_level, l.subject, l.syllabus_key, l.sort_order, l.title`,
    values
  );
  return rows.map((row) => ({ ...row, progress: row.has_progress ? toProgress(row) : null }));
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** A lesson by its id or its slug. Anything else is "not found". */
export async function findLesson(idOrSlug: string): Promise<LessonRow | null> {
  const byId = UUID.test(idOrSlug);
  if (!byId && !SLUG.test(idOrSlug)) return null;
  const db = await lessonsDb();
  const { rows } = await db.query<LessonRow>(
    `SELECT ${LESSON_COLUMNS} FROM lessons.lessons WHERE ${byId ? 'id' : 'slug'} = $1`,
    [idOrSlug]
  );
  return rows[0] ?? null;
}

/** The published version in `lang`, else the published English one, else any published version. */
export async function findPublishedVersion(
  lessonId: string,
  lang: LessonLang
): Promise<VersionRow | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM lessons.lesson_versions
      WHERE lesson_id = $1 AND status = 'published'
      ORDER BY (lang = $2) DESC, (lang = 'en-IN') DESC, version DESC LIMIT 1`,
    [lessonId, lang]
  );
  return rows[0] ?? null;
}

/** Languages that currently have a published version for this lesson. */
export async function listPublishedLangs(lessonId: string): Promise<LessonLang[]> {
  const db = await lessonsDb();
  const { rows } = await db.query<{ lang: LessonLang }>(
    `SELECT DISTINCT lang FROM lessons.lesson_versions
      WHERE lesson_id = $1 AND status = 'published'
      ORDER BY lang`,
    [lessonId]
  );
  return rows.map((r) => r.lang);
}

export async function getProgress(
  userId: string,
  lessonId: string
): Promise<LessonProgress | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<ProgressRow>(
    `SELECT lesson_id, lang, last_scene_id, last_t_ms, furthest_ms, completed_at FROM lessons.progress WHERE user_id = $1 AND lesson_id = $2`,
    [userId, lessonId]
  );
  return toProgress(rows[0]);
}

/**
 * Save where the student is. `furthest_ms` only grows, and a lesson once
 * completed stays completed, so a replay never loses credit.
 */
export async function saveProgress(
  userId: string,
  lessonId: string,
  input: ProgressInput
): Promise<LessonProgress> {
  const db = await lessonsDb();
  const { rows } = await db.query<ProgressRow>(
    `INSERT INTO lessons.progress (user_id, lesson_id, version_id, lang, last_scene_id, last_t_ms, furthest_ms, completed_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END, now())
     ON CONFLICT (user_id, lesson_id) DO UPDATE SET
       version_id = EXCLUDED.version_id,
       lang = EXCLUDED.lang,
       last_scene_id = EXCLUDED.last_scene_id,
       last_t_ms = EXCLUDED.last_t_ms,
       furthest_ms = GREATEST(lessons.progress.furthest_ms, EXCLUDED.furthest_ms),
       completed_at = COALESCE(lessons.progress.completed_at, EXCLUDED.completed_at),
       updated_at = now()
     RETURNING lesson_id, lang, last_scene_id, last_t_ms, furthest_ms, completed_at`,
    [
      userId,
      lessonId,
      input.versionId,
      input.lang,
      input.sceneId,
      input.tMs,
      Math.max(input.tMs, input.furthestMs),
      input.completed,
    ]
  );
  return toProgress(rows[0]) as LessonProgress;
}

/** Insert events once each: a retried request cannot count an answer twice. */
export async function insertEvents(
  userId: string,
  lessonId: string,
  input: EventsInput
): Promise<number> {
  const db = await lessonsDb();
  let stored = 0;
  for (const event of input.events) {
    const result = await db.query(
      `INSERT INTO lessons.events (id, user_id, lesson_id, version_id, scene_id, kind, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) ON CONFLICT (id) DO NOTHING`,
      [
        event.id,
        userId,
        lessonId,
        input.versionId,
        event.sceneId,
        event.kind,
        JSON.stringify(event.payload),
      ]
    );
    stored += result.rowCount ?? 0;
  }
  return stored;
}

/** True when this student's latest answer to any concept check of the lesson was wrong. */
export async function hasMissedCheck(userId: string, lessonId: string): Promise<boolean> {
  const db = await lessonsDb();
  const { rows } = await db.query<{ missed: boolean }>(
    `SELECT bool_or(NOT correct) AS missed FROM (
       SELECT DISTINCT ON (scene_id) (payload->>'correct')::boolean AS correct
         FROM lessons.events
        WHERE user_id = $1 AND lesson_id = $2 AND kind = 'gate_answer'
        ORDER BY scene_id, created_at DESC
     ) latest`,
    [userId, lessonId]
  );
  return rows[0]?.missed === true;
}

// ─── Admin reads and writes ─────────────────────────────────────────────────

export type AdminLesson = LessonRow & { versions: VersionMeta[] };

export async function listAdminLessons(): Promise<AdminLesson[]> {
  const db = await lessonsDb();
  const lessons = await db.query<LessonRow>(
    `SELECT ${LESSON_COLUMNS} FROM lessons.lessons ORDER BY updated_at DESC LIMIT 500`
  );
  if (!lessons.rows.length) return [];
  const versions = await db.query<VersionMeta>(
    `SELECT ${VERSION_META_COLUMNS} FROM lessons.lesson_versions WHERE lesson_id = ANY($1::uuid[]) ORDER BY lang, version DESC`,
    [lessons.rows.map((l) => l.id)]
  );
  return lessons.rows.map((lesson) => ({
    ...lesson,
    versions: versions.rows.filter((v) => v.lesson_id === lesson.id),
  }));
}

export async function findVersion(versionId: string): Promise<VersionRow | null> {
  if (!UUID.test(versionId)) return null;
  const db = await lessonsDb();
  const { rows } = await db.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM lessons.lesson_versions WHERE id = $1`,
    [versionId]
  );
  return rows[0] ?? null;
}

export async function listReviews(versionId: string): Promise<ReviewRow[]> {
  const db = await lessonsDb();
  const { rows } = await db.query<ReviewRow>(
    `SELECT id, version_id, scene_id, beat_id, reviewer_id, kind, comment, status, created_at, resolved_at
       FROM lessons.reviews WHERE version_id = $1 ORDER BY created_at`,
    [versionId]
  );
  return rows;
}

export type ImportInput = {
  script: BoardScript;
  timings: Record<string, SceneTiming>;
  warnings: ScriptIssue[];
  durationMs: number;
  access?: LessonAccess;
};

/**
 * Store an imported script as a new version waiting for review. The lesson
 * row is created the first time its slug is seen; later imports add versions.
 * The version number is the next one for that lesson and language, and the
 * stored script carries it.
 */
export async function importVersion(
  adminId: string,
  input: ImportInput
): Promise<{ lesson: LessonRow; version: VersionRow; created: boolean }> {
  const db = await lessonsDb();
  const client = await db.connect();
  const { script } = input;
  try {
    await client.query('BEGIN');
    const existing = await client.query<LessonRow>(
      `SELECT ${LESSON_COLUMNS} FROM lessons.lessons WHERE slug = $1 FOR UPDATE`,
      [script.lesson_id]
    );
    let lesson = existing.rows[0];
    const created = !lesson;
    if (!lesson) {
      const inserted = await client.query<LessonRow>(
        `INSERT INTO lessons.lessons (id, slug, title, class_level, subject, syllabus_key, bank_chapters, concepts, exam_tags, access, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${LESSON_COLUMNS}`,
        [
          randomUUID(),
          script.lesson_id,
          script.title,
          script.class_level,
          script.subject,
          script.syllabus_key,
          script.bank_chapters,
          script.concepts,
          script.exam_tags,
          input.access ?? 'free',
          adminId,
        ]
      );
      lesson = inserted.rows[0];
    }
    const next = await client.query<{ version: number }>(
      `SELECT COALESCE(max(version), 0) + 1 AS version FROM lessons.lesson_versions WHERE lesson_id = $1 AND lang = $2`,
      [lesson.id, script.lang]
    );
    const version = next.rows[0].version;
    const stored: BoardScript = { ...script, version };
    const row = await client.query<VersionRow>(
      `INSERT INTO lessons.lesson_versions (id, lesson_id, lang, version, status, board_script, timings, validation, audio_prefix, duration_ms, created_by)
       VALUES ($1, $2, $3, $4, 'review', $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10) RETURNING ${VERSION_COLUMNS}`,
      [
        randomUUID(),
        lesson.id,
        script.lang,
        version,
        JSON.stringify(stored),
        JSON.stringify(input.timings),
        JSON.stringify(input.warnings),
        lessonAudioPrefix(lesson.id, version, script.lang),
        input.durationMs,
        adminId,
      ]
    );
    await client.query(`UPDATE lessons.lessons SET updated_at = now() WHERE id = $1`, [lesson.id]);
    await client.query('COMMIT');
    return { lesson, version: row.rows[0], created };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Move a version from one of `from` to `to`. Null when it was not in one of those states. */
export async function setVersionStatus(
  versionId: string,
  from: readonly LessonVersionStatus[],
  to: LessonVersionStatus,
  approverId?: string
): Promise<VersionMeta | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<VersionMeta>(
    `UPDATE lessons.lesson_versions
        SET status = $2,
            approved_by = CASE WHEN $2 = 'approved' THEN $4 ELSE approved_by END,
            approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END,
            updated_at = now()
      WHERE id = $1 AND status = ANY($3::text[])
      RETURNING ${VERSION_META_COLUMNS}`,
    [versionId, to, from, approverId ?? null]
  );
  return rows[0] ?? null;
}

export async function countOpenFlags(versionId: string): Promise<number> {
  const db = await lessonsDb();
  const { rows } = await db.query<{ count: string }>(
    `SELECT count(*) AS count FROM lessons.reviews WHERE version_id = $1 AND kind = 'flag' AND status = 'open'`,
    [versionId]
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Publish an approved version: the version it replaces becomes `superseded`,
 * and the lesson takes its catalog details from the newly published script.
 * One transaction, so there is never a moment with two published versions
 * (the partial unique index would refuse it) or none.
 */
export async function publishVersion(
  versionId: string
): Promise<{ lesson: LessonRow; version: VersionMeta; replaced: string | null } | null> {
  const db = await lessonsDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM lessons.lesson_versions WHERE id = $1 FOR UPDATE`,
      [versionId]
    );
    const version = found.rows[0];
    if (!version || version.status !== 'approved') {
      await client.query('ROLLBACK');
      return null;
    }
    const replaced = await client.query<{ id: string }>(
      `UPDATE lessons.lesson_versions SET status = 'superseded', updated_at = now()
        WHERE lesson_id = $1 AND lang = $2 AND status = 'published' RETURNING id`,
      [version.lesson_id, version.lang]
    );
    const published = await client.query<VersionMeta>(
      `UPDATE lessons.lesson_versions SET status = 'published', published_at = now(), updated_at = now() WHERE id = $1 RETURNING ${VERSION_META_COLUMNS}`,
      [versionId]
    );
    const script = version.board_script;
    // The English version names the lesson; a Hinglish re-voice does not rename it.
    const lesson = await client.query<LessonRow>(
      version.lang === 'en-IN'
        ? `UPDATE lessons.lessons
              SET title = $2, class_level = $3, subject = $4, syllabus_key = $5, bank_chapters = $6, concepts = $7, exam_tags = $8,
                  status = CASE WHEN status = 'retired' THEN status ELSE 'published' END,
                  published_at = COALESCE(published_at, now()), updated_at = now()
            WHERE id = $1 RETURNING ${LESSON_COLUMNS}`
        : `UPDATE lessons.lessons
              SET status = CASE WHEN status = 'retired' THEN status ELSE 'published' END,
                  published_at = COALESCE(published_at, now()), updated_at = now()
            WHERE id = $1 RETURNING ${LESSON_COLUMNS}`,
      version.lang === 'en-IN'
        ? [
            version.lesson_id,
            script.title,
            script.class_level,
            script.subject,
            script.syllabus_key,
            script.bank_chapters,
            script.concepts,
            script.exam_tags,
          ]
        : [version.lesson_id]
    );
    await client.query('COMMIT');
    return {
      lesson: lesson.rows[0],
      version: published.rows[0],
      replaced: replaced.rows[0]?.id ?? null,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function setLessonStatus(
  lessonId: string,
  from: LessonStatus,
  to: LessonStatus
): Promise<LessonRow | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<LessonRow>(
    `UPDATE lessons.lessons SET status = $3, updated_at = now() WHERE id = $1 AND status = $2 RETURNING ${LESSON_COLUMNS}`,
    [lessonId, from, to]
  );
  return rows[0] ?? null;
}

export async function updateLessonSettings(
  lessonId: string,
  fields: { access?: LessonAccess; sortOrder?: number }
): Promise<LessonRow | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<LessonRow>(
    `UPDATE lessons.lessons SET access = COALESCE($2, access), sort_order = COALESCE($3, sort_order), updated_at = now()
      WHERE id = $1 RETURNING ${LESSON_COLUMNS}`,
    [lessonId, fields.access ?? null, fields.sortOrder ?? null]
  );
  return rows[0] ?? null;
}

export async function hasPublishedVersion(lessonId: string): Promise<boolean> {
  const db = await lessonsDb();
  const { rowCount } = await db.query(
    `SELECT 1 FROM lessons.lesson_versions WHERE lesson_id = $1 AND status = 'published' LIMIT 1`,
    [lessonId]
  );
  return (rowCount ?? 0) > 0;
}

export async function addReview(input: {
  versionId: string;
  reviewerId: string;
  sceneId: string | null;
  beatId: string | null;
  kind: LessonReviewKind;
  comment: string;
}): Promise<ReviewRow> {
  const db = await lessonsDb();
  const { rows } = await db.query<ReviewRow>(
    `INSERT INTO lessons.reviews (id, version_id, scene_id, beat_id, reviewer_id, kind, comment)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, version_id, scene_id, beat_id, reviewer_id, kind, comment, status, created_at, resolved_at`,
    [
      randomUUID(),
      input.versionId,
      input.sceneId,
      input.beatId,
      input.reviewerId,
      input.kind,
      input.comment,
    ]
  );
  return rows[0];
}

export async function resolveReview(reviewId: string): Promise<ReviewRow | null> {
  if (!UUID.test(reviewId)) return null;
  const db = await lessonsDb();
  const { rows } = await db.query<ReviewRow>(
    `UPDATE lessons.reviews SET status = 'resolved', resolved_at = now() WHERE id = $1 AND status = 'open'
     RETURNING id, version_id, scene_id, beat_id, reviewer_id, kind, comment, status, created_at, resolved_at`,
    [reviewId]
  );
  return rows[0] ?? null;
}

export const stamp = iso;
