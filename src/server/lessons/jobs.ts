/**
 * Lesson explainer — the authoring pipeline's jobs (allmd/LESSON_EXPLAINER_PLAN.md
 * §7 Phase 3).
 *
 * The worker (origin-ai `lesson-worker`) holds no state. Everything about a
 * job lives in its `lessons.generation_jobs` row: the input it was given, the
 * checkpoints it has reached (`artifacts`), its lease and its spend. A job
 * also reserves its version up front: a `draft` row in lesson_versions, so
 * the version number and the narration prefix are known before any audio is
 * written, and nothing else can take that number.
 *
 * Life of a job: queued → processing (claimed, with a run id and a lease) →
 * succeeded | failed | cancelled. The worker reports through
 * `/api/internal/lessons/worker` (worker-api.ts); a callback whose run id is
 * not the job's current one is refused, so a stale or duplicate run can never
 * overwrite a newer one. A worker that stops reporting loses its lease and the
 * drain cron hands the job, with its checkpoints, to a fresh run.
 */

import { randomUUID } from 'node:crypto';

import { after } from 'next/server';

import type { BoardScript } from '@/lib/lesson/board-script';
import { isReservedLessonSlug, lessonAudioPrefix, type LessonAccess, type LessonLang } from '@/lib/lesson/lesson-api';
import { listSyllabusChapters } from '@/lib/notes/syllabus';
import { slugify } from '@/lib/notes/rules';

import { chapterNameFor } from './chapters';
import { gatherSources, type LessonSources } from './sources';
import { LessonError, lessonsDb, type LessonRow, type VersionRow } from './store';

export const JOB_KINDS = ['generate', 'revoice', 'variant'] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export const JOB_STATUSES = ['queued', 'processing', 'succeeded', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_LEASE_MINUTES = 15;
export const JOB_MAX_ATTEMPTS = 3;
/** A job queued longer than this was never dispatched (no worker answered); the drain sends it again. */
export const JOB_QUEUED_RESEND_MINUTES = 2;
export const DEFAULT_MAX_CONCURRENT_JOBS = 2;
export const DEFAULT_DAILY_JOB_LIMIT = 30;
/** What a draft version holds until its job completes. Never shown in a player. */
export const PENDING_SCRIPT = Object.freeze({ pending: true });

export type JobRow = {
  id: string;
  lesson_id: string;
  version_id: string | null;
  source_version_id: string | null;
  kind: JobKind;
  lang: LessonLang;
  status: JobStatus;
  stage: string;
  attempts: number;
  run_id: string | null;
  lease_until: Date | string | null;
  input: Record<string, unknown>;
  artifacts: Record<string, unknown>;
  cost: Record<string, unknown>;
  error_code: string | null;
  error_detail: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
};

export const JOB_COLUMNS = `id, lesson_id, version_id, source_version_id, kind, lang, status, stage, attempts, run_id, lease_until,
  input, artifacts, cost, error_code, error_detail, created_by, created_at, updated_at, started_at, finished_at`;

/** Is this a real script, or a draft version's placeholder? */
export function isPendingScript(script: unknown): boolean {
  return !script || typeof script !== 'object' || !Array.isArray((script as { scenes?: unknown }).scenes);
}

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= max ? value : fallback;
}

export function jobLimits(env: Record<string, string | undefined> = process.env) {
  return {
    concurrent: positiveInt(env.LESSON_MAX_CONCURRENT_JOBS, DEFAULT_MAX_CONCURRENT_JOBS, 20),
    daily: positiveInt(env.LESSON_DAILY_JOB_LIMIT, DEFAULT_DAILY_JOB_LIMIT, 1000),
  };
}

// ─── Creating jobs ──────────────────────────────────────────────────────────

const EXAM_TAG: Record<string, 'JEE' | 'NEET' | 'CBSE'> = { jee: 'JEE', neet: 'NEET', boards: 'CBSE' };

export type GenerateInput = {
  syllabusKey: string;
  title?: string;
  /** What this lesson covers inside the chapter, in a line ("Projectile motion"). */
  focus?: string;
  access?: LessonAccess;
};

type Queryable = { query: <T = unknown>(text: string, values?: unknown[]) => Promise<{ rows: T[]; rowCount: number | null }> };

/** Reserve the next version number as a draft row, so its narration prefix is fixed. */
async function reserveDraftVersion(client: Queryable, lessonId: string, lang: LessonLang, adminId: string, baseVersionId: string | null): Promise<{ id: string; version: number; audioPrefix: string }> {
  const next = await client.query<{ version: number }>(
    `SELECT COALESCE(max(version), 0) + 1 AS version FROM lessons.lesson_versions WHERE lesson_id = $1 AND lang = $2`,
    [lessonId, lang]
  );
  const version = next.rows[0].version;
  const id = randomUUID();
  const audioPrefix = lessonAudioPrefix(lessonId, version, lang);
  await client.query(
    `INSERT INTO lessons.lesson_versions (id, lesson_id, lang, version, base_version_id, status, board_script, audio_prefix, duration_ms, created_by)
     VALUES ($1, $2, $3, $4, $5, 'draft', $6::jsonb, $7, 0, $8)`,
    [id, lessonId, lang, version, baseVersionId, JSON.stringify(PENDING_SCRIPT), audioPrefix, adminId]
  );
  return { id, version, audioPrefix };
}

async function insertJob(
  client: Queryable,
  job: { lessonId: string; versionId: string; sourceVersionId: string | null; kind: JobKind; lang: LessonLang; input: Record<string, unknown>; adminId: string }
): Promise<JobRow> {
  const { rows } = await client.query<JobRow>(
    `INSERT INTO lessons.generation_jobs (id, lesson_id, version_id, source_version_id, kind, lang, input, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) RETURNING ${JOB_COLUMNS}`,
    [randomUUID(), job.lessonId, job.versionId, job.sourceVersionId, job.kind, job.lang, JSON.stringify(job.input), job.adminId]
  );
  return rows[0];
}

async function inTransaction<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
  const db = await lessonsDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client as unknown as Queryable);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** A new lesson for a syllabus chapter, and the job that writes its first version. */
export async function createGenerateJob(adminId: string, input: GenerateInput): Promise<{ lesson: LessonRow; job: JobRow }> {
  const chapter = listSyllabusChapters().find((entry) => entry.key === input.syllabusKey);
  if (!chapter) throw new LessonError(400, 'invalid_chapter', 'Choose a chapter from the syllabus.');
  const title = (input.title?.trim() || chapter.name).slice(0, 120);
  const focus = (input.focus?.trim() || title).slice(0, 200);
  const examTags = [...new Set(chapter.exams.map((exam) => EXAM_TAG[exam]).filter(Boolean))];
  const lessonId = randomUUID();
  const sources: LessonSources = await gatherSources(chapter.key, chapter.bankChapters, lessonId);

  return inTransaction(async (client) => {
    const named = slugify(title) || 'lesson';
    const base = isReservedLessonSlug(named) ? `${named}-lesson` : named;
    const taken = await client.query<{ slug: string }>(`SELECT slug FROM lessons.lessons WHERE slug LIKE $1`, [`${base}%`]);
    const used = new Set(taken.rows.map((row) => row.slug));
    let slug = base.slice(0, 60);
    for (let n = 2; used.has(slug); n += 1) slug = `${base.slice(0, 56)}-${n}`;

    const lesson = await client.query<LessonRow>(
      `INSERT INTO lessons.lessons (id, slug, title, class_level, subject, syllabus_key, bank_chapters, concepts, exam_tags, access, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '{}', $8, $9, $10)
       RETURNING id, slug, title, class_level, subject, syllabus_key, bank_chapters, concepts, exam_tags, access, status, sort_order,
                 created_by, created_at, updated_at, published_at`,
      [lessonId, slug, title, chapter.classLevel, chapter.subject, chapter.key, chapter.bankChapters, examTags, input.access ?? 'free', adminId]
    );
    const draft = await reserveDraftVersion(client, lessonId, 'en-IN', adminId, null);
    const job = await insertJob(client, {
      lessonId,
      versionId: draft.id,
      sourceVersionId: null,
      kind: 'generate',
      lang: 'en-IN',
      adminId,
      input: { focus, chapterName: chapter.name, sources },
    });
    return { lesson: lesson.rows[0], job };
  });
}

/** A new version that voices an existing script (a hand-written lesson, or a fix). */
export async function createRevoiceJob(adminId: string, source: VersionRow): Promise<JobRow> {
  if (isPendingScript(source.board_script)) throw new LessonError(409, 'still_generating', 'This version is still being generated.');
  return inTransaction(async (client) => {
    const draft = await reserveDraftVersion(client, source.lesson_id, source.lang, adminId, source.id);
    return insertJob(client, {
      lessonId: source.lesson_id,
      versionId: draft.id,
      sourceVersionId: source.id,
      kind: 'revoice',
      lang: source.lang,
      adminId,
      input: { script: source.board_script },
    });
  });
}

/** A Hinglish version of an English one: the narration is translated with its marks, the board stays. */
export async function createVariantJob(adminId: string, source: VersionRow, lang: LessonLang): Promise<JobRow> {
  if (isPendingScript(source.board_script)) throw new LessonError(409, 'still_generating', 'This version is still being generated.');
  if (source.lang !== 'en-IN') throw new LessonError(400, 'invalid_source', 'Make a variant from an English version.');
  if (lang === 'en-IN') throw new LessonError(400, 'invalid_lang', 'Choose a language other than English.');
  return inTransaction(async (client) => {
    const draft = await reserveDraftVersion(client, source.lesson_id, lang, adminId, source.id);
    return insertJob(client, {
      lessonId: source.lesson_id,
      versionId: draft.id,
      sourceVersionId: source.id,
      kind: 'variant',
      lang,
      adminId,
      input: { script: source.board_script, targetLang: lang },
    });
  });
}

// ─── Reading jobs ───────────────────────────────────────────────────────────

export async function listJobs(limit = 50): Promise<Array<JobRow & { lesson_title: string; version: number | null }>> {
  const db = await lessonsDb();
  const { rows } = await db.query<JobRow & { lesson_title: string; version: number | null }>(
    `SELECT ${JOB_COLUMNS.split(',')
      .map((c) => `j.${c.trim()}`)
      .join(', ')}, l.title AS lesson_title, v.version
       FROM lessons.generation_jobs j
       JOIN lessons.lessons l ON l.id = j.lesson_id
       LEFT JOIN lessons.lesson_versions v ON v.id = j.version_id
      ORDER BY j.created_at DESC
      LIMIT $1`,
    [Math.min(Math.max(limit, 1), 200)]
  );
  return rows;
}

export async function findJob(jobId: string): Promise<JobRow | null> {
  if (!/^[0-9a-f-]{36}$/iu.test(jobId)) return null;
  const db = await lessonsDb();
  const { rows } = await db.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM lessons.generation_jobs WHERE id = $1`, [jobId]);
  return rows[0] ?? null;
}

// ─── Claiming, cancelling, retrying ─────────────────────────────────────────

/**
 * Hand the job to a new run: a fresh run id, a lease, one more attempt. Only a
 * queued job, or a processing job whose lease ran out, can be claimed, and only
 * while it has attempts left. Atomic, so two dispatchers never both win.
 */
export async function claimJob(jobId: string): Promise<JobRow | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<JobRow>(
    `UPDATE lessons.generation_jobs
        SET status = 'processing', run_id = $2, attempts = attempts + 1,
            lease_until = now() + make_interval(mins => $3),
            started_at = COALESCE(started_at, now()),
            stage = CASE WHEN stage = 'queued' THEN 'starting' ELSE stage END,
            updated_at = now()
      WHERE id = $1 AND attempts < $4
        AND (status = 'queued' OR (status = 'processing' AND lease_until < now()))
      RETURNING ${JOB_COLUMNS}`,
    [jobId, randomUUID(), JOB_LEASE_MINUTES, JOB_MAX_ATTEMPTS]
  );
  return rows[0] ?? null;
}

/** Finish a job that will not succeed, and mark its reserved version rejected. */
export async function failJob(jobId: string, code: string, detail: string, onlyRunId?: string): Promise<JobRow | null> {
  return inTransaction(async (client) => {
    const { rows } = await client.query<JobRow>(
      `UPDATE lessons.generation_jobs
          SET status = 'failed', error_code = $2, error_detail = $3, finished_at = now(), lease_until = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('queued', 'processing') AND ($4::uuid IS NULL OR run_id = $4::uuid)
        RETURNING ${JOB_COLUMNS}`,
      [jobId, code.slice(0, 60), detail.slice(0, 2000), onlyRunId ?? null]
    );
    const job = rows[0];
    if (job?.version_id) {
      await client.query(`UPDATE lessons.lesson_versions SET status = 'rejected', updated_at = now() WHERE id = $1 AND status = 'draft'`, [job.version_id]);
    }
    return job ?? null;
  });
}

export async function cancelJob(jobId: string): Promise<JobRow> {
  const job = await inTransaction(async (client) => {
    const { rows } = await client.query<JobRow>(
      `UPDATE lessons.generation_jobs
          SET status = 'cancelled', finished_at = now(), lease_until = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('queued', 'processing') RETURNING ${JOB_COLUMNS}`,
      [jobId]
    );
    if (rows[0]?.version_id) {
      await client.query(`UPDATE lessons.lesson_versions SET status = 'rejected', updated_at = now() WHERE id = $1 AND status = 'draft'`, [rows[0].version_id]);
    }
    return rows[0] ?? null;
  });
  if (!job) throw new LessonError(409, 'wrong_status', 'Only a queued or running job can be cancelled.');
  return job;
}

/** Run a failed or cancelled job again from its checkpoints, on the same reserved version. */
export async function retryJob(jobId: string): Promise<JobRow> {
  const job = await inTransaction(async (client) => {
    const { rows } = await client.query<JobRow>(
      `UPDATE lessons.generation_jobs
          SET status = 'queued', attempts = 0, run_id = NULL, lease_until = NULL, error_code = NULL, error_detail = NULL,
              finished_at = NULL, updated_at = now()
        WHERE id = $1 AND status IN ('failed', 'cancelled') RETURNING ${JOB_COLUMNS}`,
      [jobId]
    );
    if (rows[0]?.version_id) {
      await client.query(`UPDATE lessons.lesson_versions SET status = 'draft', updated_at = now() WHERE id = $1 AND status = 'rejected'`, [rows[0].version_id]);
    }
    return rows[0] ?? null;
  });
  if (!job) throw new LessonError(409, 'wrong_status', 'Only a failed or cancelled job can be tried again.');
  return job;
}

// ─── Dispatch ───────────────────────────────────────────────────────────────

export type WorkerConfig = { baseUrl: string; token: string; timeoutMs: number };

export function workerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig | null {
  const baseUrl = env.LESSON_WORKER_URL?.trim().replace(/\/+$/u, '');
  const token = env.LESSON_WORKER_TOKEN?.trim();
  if (!baseUrl || !token || !/^https?:\/\//u.test(baseUrl)) return null;
  const raw = Number(env.LESSON_WORKER_TIMEOUT_MS);
  // The worker runs the whole job inside the request; wait just under the route's maxDuration.
  const timeoutMs = Number.isFinite(raw) && raw >= 5_000 ? Math.min(raw, 780_000) : 780_000;
  return { baseUrl, token, timeoutMs };
}

/** What the worker is sent: the job, its lesson, the reserved version, its input and checkpoints. */
export async function jobPayload(job: JobRow): Promise<Record<string, unknown>> {
  const db = await lessonsDb();
  const lesson = await db.query<LessonRow>(
    `SELECT id, slug, title, class_level, subject, syllabus_key, bank_chapters, concepts, exam_tags FROM lessons.lessons WHERE id = $1`,
    [job.lesson_id]
  );
  const version = await db.query<{ id: string; version: number; lang: LessonLang; audio_prefix: string }>(
    `SELECT id, version, lang, audio_prefix FROM lessons.lesson_versions WHERE id = $1`,
    [job.version_id]
  );
  const l = lesson.rows[0];
  const v = version.rows[0];
  return {
    jobId: job.id,
    runId: job.run_id,
    kind: job.kind,
    lang: job.lang,
    lesson: {
      id: l.id,
      slug: l.slug,
      title: l.title,
      classLevel: l.class_level,
      subject: l.subject,
      syllabusKey: l.syllabus_key,
      chapterName: chapterNameFor(l.syllabus_key),
      bankChapters: l.bank_chapters,
      concepts: l.concepts,
      examTags: l.exam_tags,
    },
    version: v ? { id: v.id, version: v.version, lang: v.lang, audioPrefix: v.audio_prefix } : null,
    input: job.input,
    artifacts: job.artifacts,
    // What earlier runs of this job spent. Each run reports a running total that replaces the
    // stored one, so the worker starts counting from here; a retry then adds to it.
    costSoFar: job.cost ?? {},
  };
}

export type DispatchOutcome =
  | { kind: 'skipped'; reason: 'not_configured' | 'not_claimed' }
  | { kind: 'accepted' | 'retry'; status?: number }
  | { kind: 'rejected'; status: number };

/**
 * Claim the job and send it to the worker, then wait for the worker's answer
 * (the worker runs the job inside the request). Never throws.
 */
export async function dispatchJob(jobId: string, deps: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {}): Promise<DispatchOutcome> {
  const config = workerConfig(deps.env ?? process.env);
  if (!config) return { kind: 'skipped', reason: 'not_configured' };
  const job = await claimJob(jobId);
  if (!job) return { kind: 'skipped', reason: 'not_claimed' };

  let status: number;
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${config.baseUrl}/v1/lesson-jobs/${job.id}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
      body: JSON.stringify(await jobPayload(job)),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    status = response.status;
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    // Network error or our timeout: the lease runs out and the drain retries from the checkpoints.
    console.warn(`[lessons] dispatch of job ${job.id} did not complete:`, error instanceof Error ? error.message : error);
    return { kind: 'retry' };
  }
  if (status === 401 || status === 403 || status === 404) {
    console.error(`[lessons] the worker refused job ${job.id} with HTTP ${status}; check LESSON_WORKER_URL / LESSON_WORKER_TOKEN`);
    await failJob(job.id, 'worker_rejected', `The lesson worker refused the job (HTTP ${status}).`, job.run_id ?? undefined).catch(() => undefined);
    return { kind: 'rejected', status };
  }
  return status >= 200 && status < 300 ? { kind: 'accepted', status } : { kind: 'retry', status };
}

/** Dispatch after the response is sent, keeping the invocation alive until the worker answers. */
export function scheduleDispatch(jobId: string): void {
  const run = () =>
    dispatchJob(jobId).catch((error: unknown) => {
      console.warn(`[lessons] dispatch of job ${jobId} crashed`, error);
    });
  try {
    after(run);
  } catch {
    void run();
  }
}

export type DrainResult = { dispatched: string[]; expired: string[]; skipped?: 'not_configured' | 'daily_limit' };

/**
 * The cron: re-send jobs that were never picked up or whose run went quiet,
 * within the concurrency and daily limits, and fail jobs that used every attempt.
 */
export async function drainJobs(env: Record<string, string | undefined> = process.env): Promise<DrainResult> {
  const db = await lessonsDb();
  const expired = await db.query<{ id: string }>(
    `SELECT id FROM lessons.generation_jobs
      WHERE status = 'processing' AND lease_until < now() AND attempts >= $1`,
    [JOB_MAX_ATTEMPTS]
  );
  for (const row of expired.rows) {
    await failJob(row.id, 'worker_unavailable', `The lesson worker stopped answering ${JOB_MAX_ATTEMPTS} times.`);
  }
  const result: DrainResult = { dispatched: [], expired: expired.rows.map((row) => row.id) };
  if (!workerConfig(env)) return { ...result, skipped: 'not_configured' };

  const limits = jobLimits(env);
  const counts = await db.query<{ running: string; today: string }>(
    `SELECT count(*) FILTER (WHERE status = 'processing' AND lease_until >= now()) AS running,
            count(*) FILTER (WHERE started_at >= date_trunc('day', now())) AS today
       FROM lessons.generation_jobs`
  );
  const running = Number(counts.rows[0]?.running ?? 0);
  const today = Number(counts.rows[0]?.today ?? 0);
  if (today >= limits.daily) return { ...result, skipped: 'daily_limit' };
  const room = Math.max(0, Math.min(limits.concurrent - running, limits.daily - today));
  if (room === 0) return result;

  const due = await db.query<{ id: string }>(
    `SELECT id FROM lessons.generation_jobs
      WHERE attempts < $1
        AND ((status = 'queued' AND updated_at < now() - make_interval(mins => $2))
          OR (status = 'processing' AND lease_until < now()))
      ORDER BY created_at
      LIMIT $3`,
    [JOB_MAX_ATTEMPTS, JOB_QUEUED_RESEND_MINUTES, room]
  );
  for (const row of due.rows) {
    scheduleDispatch(row.id);
    result.dispatched.push(row.id);
  }
  return result;
}

/** Jobs started today, for the admin page and the create-time check. */
export async function jobsStartedToday(): Promise<number> {
  const db = await lessonsDb();
  const { rows } = await db.query<{ today: string }>(
    `SELECT count(*) AS today FROM lessons.generation_jobs WHERE created_at >= date_trunc('day', now())`
  );
  return Number(rows[0]?.today ?? 0);
}

export type { BoardScript };
