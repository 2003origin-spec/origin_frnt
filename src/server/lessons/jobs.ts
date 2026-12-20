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
 *
 * A long job runs in parts (plan §17). One request cannot carry a 30-minute
 * lesson: the site waits 13 minutes for the worker at most and the platform
 * ends a request at 30. So the worker is told how long a part may run
 * (`budget`), stops at a checkpoint when that time is up and reports `yield`;
 * the job goes back to `queued` and the next part is sent at once.
 *
 * Two counters keep that honest. `attempts` counts runs in a row that stored
 * nothing new: a checkpoint that adds to the job's saved work, or a yield,
 * starts the count again, so only a job that is truly stuck runs out of them.
 * `steps` counts every run a job has had, and is its hard limit.
 *
 * While it works, the worker keeps the answer to its request open with a byte
 * every few seconds (Node's fetch gives up on a silent answer after 5 minutes,
 * whatever timeout is asked for) and sends a heartbeat, which keeps its lease
 * short: a run that dies is noticed in minutes, not after the full lease.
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
/** The lease of a run that sends heartbeats (one a minute): four missed in a row and the job is taken over. */
export const JOB_HEARTBEAT_LEASE_MINUTES = 4;
export const JOB_MAX_ATTEMPTS = 3;
/** Runs a job may have. A 30-minute lesson takes about eight; a job past this is going round in circles. */
export const JOB_MAX_STEPS = 60;
/** Lesson lengths an admin can ask for, in minutes. */
export const LESSON_TARGET_MINUTES = [8, 12, 20, 30] as const;
export const DEFAULT_TARGET_MINUTES = 12;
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
  steps: number;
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

export const JOB_COLUMNS = `id, lesson_id, version_id, source_version_id, kind, lang, status, stage, attempts, steps, run_id, lease_until,
  input, artifacts, cost, error_code, error_detail, created_by, created_at, updated_at, started_at, finished_at`;

/** What the jobs table shows. Not `input` or `artifacts`: together they are a whole lesson and its sources per row. */
const JOB_LIST_COLUMNS = `id, lesson_id, version_id, kind, lang, status, stage, attempts, steps, lease_until, cost,
  error_code, error_detail, created_at, updated_at, started_at, finished_at`;
export type JobListRow = Omit<JobRow, 'input' | 'artifacts' | 'source_version_id' | 'run_id' | 'created_by'> & {
  lesson_title: string;
  version: number | null;
  target_minutes: number | null;
};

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
  /** About how long the lesson should run: one of LESSON_TARGET_MINUTES. */
  minutes?: number;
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
      input: { focus, chapterName: chapter.name, sources, targetMinutes: input.minutes ?? DEFAULT_TARGET_MINUTES },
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

export async function listJobs(limit = 50): Promise<JobListRow[]> {
  const db = await lessonsDb();
  const { rows } = await db.query<JobListRow>(
    `SELECT ${JOB_LIST_COLUMNS.split(',')
      .map((c) => `j.${c.trim()}`)
      .join(', ')}, l.title AS lesson_title, v.version,
            CASE WHEN jsonb_typeof(j.input->'targetMinutes') = 'number' THEN (j.input->>'targetMinutes')::numeric::int END AS target_minutes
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
 * Hand the job to a new run: a fresh run id, a lease, one more attempt, one
 * more step. Only a queued job, or a processing job whose lease ran out, can
 * be claimed, and only while it has attempts and steps left. Atomic, so two
 * dispatchers never both win.
 */
export async function claimJob(jobId: string): Promise<JobRow | null> {
  const db = await lessonsDb();
  const { rows } = await db.query<JobRow>(
    `UPDATE lessons.generation_jobs
        SET status = 'processing', run_id = $2, attempts = attempts + 1, steps = steps + 1,
            lease_until = now() + make_interval(mins => $3),
            started_at = COALESCE(started_at, now()),
            stage = CASE WHEN stage = 'queued' THEN 'starting' ELSE stage END,
            updated_at = now()
      WHERE id = $1 AND attempts < $4 AND steps < $5
        AND (status = 'queued' OR (status = 'processing' AND lease_until < now()))
      RETURNING ${JOB_COLUMNS}`,
    [jobId, randomUUID(), JOB_LEASE_MINUTES, JOB_MAX_ATTEMPTS, JOB_MAX_STEPS]
  );
  return rows[0] ?? null;
}

/**
 * Put a job back in the queue when its run never started: the worker refused
 * the request. The attempt stays counted; the cron sends the job again.
 */
async function releaseClaim(jobId: string, runId: string | null): Promise<void> {
  const db = await lessonsDb();
  await db.query(
    `UPDATE lessons.generation_jobs
        SET status = 'queued', run_id = NULL, lease_until = NULL, updated_at = now()
      WHERE id = $1 AND status = 'processing' AND run_id = $2`,
    [jobId, runId]
  );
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
          SET status = 'queued', attempts = 0, steps = 0, run_id = NULL, lease_until = NULL, error_code = NULL, error_detail = NULL,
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

export type WorkerConfig = {
  baseUrl: string;
  token: string;
  /** How long a dispatch waits for the worker's answer. */
  timeoutMs: number;
  /** How long the worker may keep starting new work in one part; it then stops at a checkpoint and yields. */
  sliceMs: number;
};

/** Time left after a part's budget for the step in flight to finish and report: one model call and its callbacks. */
const SLICE_MARGIN_MS = 300_000;

/** The part budget for a given dispatch wait: well inside it, so the worker answers before the site hangs up. */
export function sliceBudgetMs(timeoutMs: number): number {
  return timeoutMs >= 2 * SLICE_MARGIN_MS ? timeoutMs - SLICE_MARGIN_MS : Math.max(10_000, Math.floor(timeoutMs / 2));
}

export function workerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig | null {
  const baseUrl = env.LESSON_WORKER_URL?.trim().replace(/\/+$/u, '');
  const token = env.LESSON_WORKER_TOKEN?.trim();
  if (!baseUrl || !token || !/^https?:\/\//u.test(baseUrl)) return null;
  const raw = Number(env.LESSON_WORKER_TIMEOUT_MS);
  // The worker runs one part of the job inside the request; wait just under the route's maxDuration.
  const timeoutMs = Number.isFinite(raw) && raw >= 5_000 ? Math.min(raw, 780_000) : 780_000;
  return { baseUrl, token, timeoutMs, sliceMs: sliceBudgetMs(timeoutMs) };
}

/** What the worker is sent: the job, its lesson, the reserved version, its input and checkpoints. */
export async function jobPayload(job: JobRow, config?: WorkerConfig | null): Promise<Record<string, unknown>> {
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
    // What this site's callbacks can do, so a newer worker still works with an older site and
    // the other way round: mending on validate, and running a job in parts.
    features: { fix: true, yield: true, keepalive: true, heartbeat: true },
    budget: { sliceMs: config?.sliceMs ?? sliceBudgetMs(780_000), step: job.steps, maxSteps: JOB_MAX_STEPS },
  };
}

export type DispatchOutcome =
  | { kind: 'skipped'; reason: 'not_configured' | 'not_claimed' }
  /** The worker ran a part of the job; `worker` is how that part ended ("succeeded", "yielded", "failed", …). */
  | { kind: 'accepted'; status: number; worker: string | null }
  /** The answer never came, or made no sense: the run may still be alive, so its lease decides. */
  | { kind: 'retry'; status?: number }
  /** The worker would not take the job now; it is back in the queue. */
  | { kind: 'released'; status: number }
  | { kind: 'rejected'; status: number };

/** What the worker said, from a body that may open with the spaces it sends to keep the answer alive. */
function readWorkerAnswer(text: string): { status?: unknown; detail?: unknown } {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as { status?: unknown; detail?: unknown }) : {};
  } catch {
    return {};
  }
}

/**
 * Claim the job and send it to the worker, then wait for the worker's answer
 * (the worker runs one part of the job inside the request). Never throws.
 */
export async function dispatchJob(jobId: string, deps: { env?: Record<string, string | undefined>; fetchImpl?: typeof fetch } = {}): Promise<DispatchOutcome> {
  const config = workerConfig(deps.env ?? process.env);
  if (!config) return { kind: 'skipped', reason: 'not_configured' };
  const job = await claimJob(jobId);
  if (!job) return { kind: 'skipped', reason: 'not_claimed' };

  let status: number;
  let answer: { status?: unknown; detail?: unknown };
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${config.baseUrl}/v1/lesson-jobs/${job.id}/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
      body: JSON.stringify(await jobPayload(job, config)),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    status = response.status;
    // The whole body: a worker that keeps its answer alive ends it with the outcome.
    answer = readWorkerAnswer(await response.text());
  } catch (error) {
    // Network error or our timeout: the run may be alive. Its lease runs out and the drain retries from the checkpoints.
    console.warn(`[lessons] dispatch of job ${job.id} did not complete:`, error instanceof Error ? error.message : error);
    return { kind: 'retry' };
  }
  if (status === 401 || status === 403 || status === 404) {
    console.error(`[lessons] the worker refused job ${job.id} with HTTP ${status}; check LESSON_WORKER_URL / LESSON_WORKER_TOKEN`);
    await failJob(job.id, 'worker_rejected', `The lesson worker refused the job (HTTP ${status}).`, job.run_id ?? undefined).catch(() => undefined);
    return { kind: 'rejected', status };
  }
  if (status >= 200 && status < 300) {
    return { kind: 'accepted', status, worker: typeof answer.status === 'string' ? answer.status : null };
  }
  const detail = typeof answer.detail === 'string' ? answer.detail.slice(0, 300) : '';
  if (/not configured|is not set/iu.test(detail)) {
    // The worker is up but missing a setting: sending the job again cannot help, so say what is missing.
    console.error(`[lessons] the worker cannot run job ${job.id}: ${detail}`);
    await failJob(job.id, 'worker_not_ready', `The lesson worker cannot run jobs yet: ${detail}`, job.run_id ?? undefined).catch(() => undefined);
    return { kind: 'rejected', status };
  }
  // Busy, starting or briefly broken (429, 5xx): the run never began, so do not wait out a lease for it.
  console.warn(`[lessons] the worker did not take job ${job.id} (HTTP ${status}); it goes back to the queue`);
  await releaseClaim(job.id, job.run_id).catch(() => undefined);
  return { kind: 'released', status };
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
  // Out of attempts (runs in a row that stored nothing) or out of steps (runs in all): nothing
  // more will be sent, so say so. What the job stored stays, and "Try again" continues from it.
  const expired = await db.query<{ id: string; spent: boolean }>(
    `SELECT id, (steps >= $2) AS spent FROM lessons.generation_jobs
      WHERE (attempts >= $1 OR steps >= $2)
        AND ((status = 'processing' AND lease_until < now())
          OR (status = 'queued' AND updated_at < now() - make_interval(mins => $3)))`,
    [JOB_MAX_ATTEMPTS, JOB_MAX_STEPS, JOB_QUEUED_RESEND_MINUTES]
  );
  for (const row of expired.rows) {
    if (row.spent) {
      await failJob(row.id, 'too_many_steps', `The job ran ${JOB_MAX_STEPS} times without finishing. Its work is saved: "Try again" continues from it.`);
    } else {
      await failJob(row.id, 'worker_unavailable', `The lesson worker stopped answering ${JOB_MAX_ATTEMPTS} times in a row.`);
    }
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
  let today = Number(counts.rows[0]?.today ?? 0);
  let room = Math.max(0, limits.concurrent - running);
  if (room === 0) return result;

  // Jobs already under way come first and are never held back by the daily limit: that
  // limit is on starting jobs, and a job between two parts has already been counted.
  const due = await db.query<{ id: string; fresh: boolean }>(
    `SELECT id, (started_at IS NULL) AS fresh FROM lessons.generation_jobs
      WHERE attempts < $1 AND steps < $4
        AND ((status = 'queued' AND updated_at < now() - make_interval(mins => $2))
          OR (status = 'processing' AND lease_until < now()))
      ORDER BY (started_at IS NULL), created_at
      LIMIT $3`,
    [JOB_MAX_ATTEMPTS, JOB_QUEUED_RESEND_MINUTES, room + limits.concurrent, JOB_MAX_STEPS]
  );
  let held = false;
  for (const row of due.rows) {
    if (room === 0) break;
    if (row.fresh) {
      if (today >= limits.daily) {
        held = true;
        continue;
      }
      today += 1;
    }
    scheduleDispatch(row.id);
    result.dispatched.push(row.id);
    room -= 1;
  }
  return held && !result.dispatched.length ? { ...result, skipped: 'daily_limit' } : result;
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
