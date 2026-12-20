/**
 * Lesson explainer — what the authoring worker reports back
 * (allmd/LESSON_EXPLAINER_PLAN.md §6 "Internal", §7 Phase 3).
 *
 *   POST /api/internal/lessons/worker   Authorization: Bearer <LESSON_WORKER_TOKEN>
 *     { action: "validate",   jobId, runId, script, profile, fix?, force? }
 *                                                                        → { ok, issues, script?, notes? }
 *     { action: "checkpoint", jobId, runId, stage, artifacts?, cost? }   → { ok: true }
 *     { action: "heartbeat",  jobId, runId }                             → { ok: true }
 *     { action: "yield",      jobId, runId, stage?, cost?, wait? }       → { ok: true, steps }
 *     { action: "complete",   jobId, runId, script, timings, audio, warnings?, flags?, cost?, modelInfo? }
 *                                                                        → { ok: true, versionId }
 *     { action: "fail",       jobId, runId, code, detail, cost? }        → { ok: true }
 *
 * One exact path, public at the edge like the log-drain receiver, so the
 * worker never holds INTERNAL_CRON_TOKEN; this handler checks its own token.
 * Every action names the job and the run it belongs to: a run that is not the
 * job's current one gets 409 `stale_run` and must stop. Every action also
 * renews the job's lease, so a run that is working is never taken for dead. A
 * run that sends heartbeats says so on each action (`heartbeat: true`) and
 * holds a short lease, so one that dies is taken over within minutes.
 *
 * "valid" here means what it means for an import: the same checks, the same
 * KaTeX build the player uses. With `fix`, the script is first mended by rule
 * (board-script-fix.ts) and the mended script comes back with a note of each
 * change; with `force` too, whatever still fails is taken out.
 *
 * `yield` is how a long job runs in parts (allmd/LESSON_EXPLAINER_PLAN.md §17):
 * the worker stops at a checkpoint before the request that carries it runs out,
 * the job goes back to the queue without using up an attempt, and the next part
 * is sent at once from here.
 */

import { timingSafeEqual } from 'node:crypto';

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { idSchema } from '@/lib/lesson/board-script';
import { parseBoardScript, type ScriptIssue } from '@/lib/lesson/board-script-check';
import { checkForAuthoring } from '@/lib/lesson/board-script-fix';
import { LESSON_AUDIO_EXTENSIONS, LESSON_MAX_POSITION_MS, isLessonAudioKey } from '@/lib/lesson/lesson-api';
import { buildTimeMap, buildTimelines } from '@/lib/lesson/timeline';
import { recordAuditEvent } from '@/server/workspaces/audit';

import {
  JOB_COLUMNS,
  JOB_HEARTBEAT_LEASE_MINUTES,
  JOB_LEASE_MINUTES,
  JOB_MAX_STEPS,
  failJob,
  scheduleDispatch,
  type JobRow,
} from './jobs';
import { LessonError, lessonsDb } from './store';
import { checkTimings, timingsSchema } from './timings-input';

export const WORKER_BODY_MAX_BYTES = 3_000_000;
/** What `complete` accepts. The worker cuts its lists to these and says so in a warning. */
export const COMPLETE_MAX_WARNINGS = 100;
export const COMPLETE_MAX_FLAGS = 200;

export function workerTokenMatches(header: string | null, env: Record<string, string | undefined> = process.env): boolean {
  const expected = env.LESSON_WORKER_TOKEN?.trim();
  if (!expected || !header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7).trim());
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const runSchema = z.object({
  jobId: z.string().uuid(),
  runId: z.string().uuid(),
  /** This run sends a heartbeat every minute, so its lease can be short. */
  heartbeat: z.boolean().optional(),
});
const costSchema = z
  .object({
    inputTokens: z.number().int().min(0).max(50_000_000).optional(),
    outputTokens: z.number().int().min(0).max(50_000_000).optional(),
    ttsCharacters: z.number().int().min(0).max(50_000_000).optional(),
    calls: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();
const flagSchema = z
  .object({
    sceneId: idSchema.nullable().optional(),
    beatId: idSchema.nullable().optional(),
    kind: z.enum(['flag', 'comment']).optional(),
    comment: z.string().min(1).max(2000),
  })
  .strict();
const audioSchema = z.record(idSchema, z.object({ key: z.string().min(1).max(300), bytes: z.number().int().min(1).max(50_000_000).optional() }).strict());

const actionSchema = z.discriminatedUnion('action', [
  runSchema.extend({
    action: z.literal('validate'),
    script: z.unknown(),
    profile: z.enum(['lesson', 'fragment']),
    fix: z.boolean().optional(),
    force: z.boolean().optional(),
  }),
  runSchema.extend({
    action: z.literal('checkpoint'),
    stage: z.string().min(1).max(40),
    artifacts: z.record(z.string(), z.unknown()).optional(),
    cost: costSchema.optional(),
  }),
  runSchema.extend({ action: z.literal('heartbeat') }),
  runSchema.extend({
    action: z.literal('yield'),
    stage: z.string().min(1).max(40).optional(),
    cost: costSchema.optional(),
    /** The worker is waiting something out (a rate limit): let the cron send the next part, not this request. */
    wait: z.boolean().optional(),
  }),
  runSchema.extend({
    action: z.literal('complete'),
    script: z.unknown(),
    timings: z.unknown().optional(),
    audio: audioSchema.optional(),
    warnings: z.array(z.string().min(1).max(500)).max(COMPLETE_MAX_WARNINGS).optional(),
    flags: z.array(flagSchema).max(COMPLETE_MAX_FLAGS).optional(),
    cost: costSchema.optional(),
    modelInfo: z.record(z.string(), z.string().max(120)).optional(),
  }),
  runSchema.extend({
    action: z.literal('fail'),
    code: z.string().regex(/^[a-z][a-z0-9_]{0,59}$/u),
    detail: z.string().min(1).max(2000),
    cost: costSchema.optional(),
  }),
]);

/** The job this run belongs to, locked for the rest of the transaction; refused when the run is stale. */
async function currentRun(client: { query: (text: string, values?: unknown[]) => Promise<{ rows: JobRow[] }> }, jobId: string, runId: string): Promise<JobRow> {
  const { rows } = await client.query(`SELECT ${JOB_COLUMNS} FROM lessons.generation_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  const job = rows[0];
  if (!job) throw new LessonError(404, 'not_found', 'No such job.');
  if (job.status !== 'processing' || job.run_id !== runId) {
    throw new LessonError(409, 'stale_run', 'This run is no longer the job\'s current run. Stop.');
  }
  return job;
}

/** Errors first and counted apart from warnings, so a long lesson's warnings never crowd an error out. */
function issuesOnly(issues: ScriptIssue[]) {
  const plain = ({ level, code, path, message }: ScriptIssue) => ({ level, code, path, message });
  return [
    ...issues.filter((issue) => issue.level === 'error').slice(0, 120).map(plain),
    ...issues.filter((issue) => issue.level !== 'error').slice(0, 40).map(plain),
  ];
}

/** Why a script failed, for a job's error text: the errors, with where they are. */
function describeErrors(issues: ScriptIssue[], limit = 6): string {
  const errors = issues.filter((issue) => issue.level === 'error');
  const shown = errors.slice(0, limit).map((issue) => `${issue.path}: ${issue.message}`).join('; ');
  return errors.length > limit ? `${shown} (and ${errors.length - limit} more)` : shown;
}

async function audit(actor: string | null, action: string, entityId: string, after: unknown) {
  if (!actor) return;
  try {
    await recordAuditEvent({ actorUserId: actor, workspaceId: null, entityType: 'lesson_version', entityId, action, after });
  } catch (error) {
    console.error('[lessons worker] audit failed:', error instanceof Error ? error.message : error);
  }
}

export async function handleWorkerAction(body: unknown): Promise<Response> {
  const parsed = actionSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    // Say which field: the worker cannot fix what it is not told.
    const where = first?.path.length ? `${first.path.map(String).join('.')}: ` : '';
    throw new LessonError(400, 'invalid_body', first ? `${where}${first.message}`.slice(0, 300) : 'Invalid body.');
  }
  const action = parsed.data;
  const db = await lessonsDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const job = await currentRun(client as never, action.jobId, action.runId);
    const leaseMinutes = action.heartbeat || action.action === 'heartbeat' ? JOB_HEARTBEAT_LEASE_MINUTES : JOB_LEASE_MINUTES;

    if (action.action === 'heartbeat') {
      await client.query(
        `UPDATE lessons.generation_jobs SET lease_until = now() + make_interval(mins => $2) WHERE id = $1`,
        [job.id, leaseMinutes]
      );
      await client.query('COMMIT');
      return NextResponse.json({ ok: true });
    }

    if (action.action === 'validate') {
      await client.query(
        `UPDATE lessons.generation_jobs SET lease_until = now() + make_interval(mins => $2) WHERE id = $1`,
        [job.id, leaseMinutes]
      );
      await client.query('COMMIT');
      return NextResponse.json(
        checkForAuthoring(action.script, { profile: action.profile, fix: action.fix, force: action.force })
      );
    }

    if (action.action === 'yield') {
      if (job.steps >= JOB_MAX_STEPS) {
        // A job that keeps handing itself on is not getting anywhere.
        await client.query('COMMIT');
        await failJob(job.id, 'too_many_steps', `The job was handed on ${JOB_MAX_STEPS} times without finishing. Its work is saved: "Try again" continues from it.`, action.runId);
        throw new LessonError(409, 'stale_run', 'The job took too many parts and was stopped.');
      }
      // Back to the queue with its attempts restored: stopping at a checkpoint is progress, not a failure.
      const moved = await client.query<{ steps: number }>(
        `UPDATE lessons.generation_jobs
            SET status = 'queued', run_id = NULL, lease_until = NULL, attempts = 0,
                stage = COALESCE($2, stage), cost = COALESCE($3::jsonb, cost), updated_at = now()
          WHERE id = $1
          RETURNING steps`,
        [job.id, action.stage ?? null, action.cost ? JSON.stringify(action.cost) : null]
      );
      await client.query('COMMIT');
      // The next part starts from this request, which stays alive for it (route maxDuration);
      // if that does not happen, the cron finds the queued job within a few minutes.
      if (!action.wait) scheduleDispatch(job.id);
      return NextResponse.json({ ok: true, steps: moved.rows[0]?.steps ?? job.steps });
    }

    if (action.action === 'checkpoint') {
      // A shallow merge: a key the worker sends replaces the stored one whole (so a map sent
      // without an entry, such as the narration of a scene that changed, drops that entry).
      // A checkpoint that adds to what is saved is progress: this run is the first of a new
      // count of attempts, so a long job is never failed for being long.
      await client.query(
        `UPDATE lessons.generation_jobs
            SET stage = $2, artifacts = artifacts || $3::jsonb, cost = COALESCE($4::jsonb, cost),
                attempts = CASE WHEN artifacts IS DISTINCT FROM (artifacts || $3::jsonb) THEN 1 ELSE attempts END,
                lease_until = now() + make_interval(mins => $5), updated_at = now()
          WHERE id = $1`,
        [job.id, action.stage, JSON.stringify(action.artifacts ?? {}), action.cost ? JSON.stringify(action.cost) : null, leaseMinutes]
      );
      await client.query('COMMIT');
      return NextResponse.json({ ok: true });
    }

    if (action.action === 'fail') {
      await client.query(`UPDATE lessons.generation_jobs SET cost = COALESCE($2::jsonb, cost) WHERE id = $1`, [job.id, action.cost ? JSON.stringify(action.cost) : null]);
      await client.query('COMMIT');
      await failJob(job.id, action.code, action.detail, action.runId);
      return NextResponse.json({ ok: true });
    }

    // complete
    const version = await client.query<{ id: string; version: number; lang: string; audio_prefix: string; status: string; lesson_id: string }>(
      `SELECT id, version, lang, audio_prefix, status, lesson_id FROM lessons.lesson_versions WHERE id = $1 FOR UPDATE`,
      [job.version_id]
    );
    const reserved = version.rows[0];
    if (!reserved || reserved.status !== 'draft') throw new LessonError(409, 'version_not_draft', 'The reserved version is no longer a draft.');
    const lesson = await client.query<{ slug: string }>(`SELECT slug FROM lessons.lessons WHERE id = $1`, [job.lesson_id]);

    // The worker cannot rename the lesson, renumber the version or change its language.
    const submitted = action.script && typeof action.script === 'object' ? (action.script as Record<string, unknown>) : {};
    const script = { ...submitted, lesson_id: lesson.rows[0].slug, version: reserved.version, lang: reserved.lang };
    const checked = parseBoardScript(script, 'lesson');
    if (!checked.ok) {
      await client.query('COMMIT');
      await failJob(job.id, 'invalid_script', `The finished script failed the lesson checks: ${describeErrors(checked.issues)}`, action.runId);
      return NextResponse.json({ ok: false, issues: issuesOnly(checked.issues) }, { status: 422 });
    }

    let timings = {};
    if (action.timings !== undefined && action.timings !== null) {
      const readTimings = timingsSchema.safeParse(action.timings);
      if (!readTimings.success) throw new LessonError(400, 'invalid_timings', 'The timings are not in the expected shape.');
      const problem = checkTimings(checked.script, readTimings.data);
      if (problem) throw new LessonError(400, 'invalid_timings', problem);
      timings = readTimings.data;
    }

    const audio = action.audio ?? {};
    for (const [sceneId, stored] of Object.entries(audio)) {
      const named = LESSON_AUDIO_EXTENSIONS.some((ext) => stored.key === `${reserved.audio_prefix}${sceneId}.${ext}`);
      if (!isLessonAudioKey(stored.key, reserved.audio_prefix) || !named || !checked.script.scenes.some((s) => s.id === sceneId)) {
        throw new LessonError(400, 'invalid_audio', `Narration for "${sceneId}" is not under this version's own prefix.`);
      }
    }

    const durationMs = buildTimeMap(checked.script, buildTimelines(checked.script, timings)).totalMs;
    if (durationMs > LESSON_MAX_POSITION_MS) {
      // Longer than a lesson's length and a student's place in it can be stored.
      await client.query('COMMIT');
      const minutes = Math.round(durationMs / 60_000);
      await failJob(job.id, 'too_long', `The voiced lesson runs about ${minutes} minutes; ${LESSON_MAX_POSITION_MS / 60_000} is the most that can be stored.`, action.runId);
      return NextResponse.json({ ok: false, issues: [] }, { status: 422 });
    }
    const validation = [
      ...checked.warnings,
      ...(action.warnings ?? []).map((message) => ({ level: 'warning' as const, code: 'pipeline', path: 'pipeline', message })),
    ];
    await client.query(
      `UPDATE lessons.lesson_versions
          SET status = 'review', board_script = $2::jsonb, timings = $3::jsonb, audio = $4::jsonb, validation = $5::jsonb,
              duration_ms = $6, model_info = $7::jsonb, updated_at = now()
        WHERE id = $1`,
      [reserved.id, JSON.stringify(checked.script), JSON.stringify(timings), JSON.stringify(audio), JSON.stringify(validation), durationMs, JSON.stringify(action.modelInfo ?? {})]
    );

    const sceneIds = new Set(checked.script.scenes.map((s) => s.id));
    const beatIds = new Set(checked.script.scenes.flatMap((s) => s.beats.map((b) => b.id)));
    for (const flag of action.flags ?? []) {
      await client.query(
        `INSERT INTO lessons.reviews (id, version_id, scene_id, beat_id, reviewer_id, kind, comment) VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
        [
          crypto.randomUUID(),
          reserved.id,
          flag.sceneId && sceneIds.has(flag.sceneId) ? flag.sceneId : null,
          flag.beatId && beatIds.has(flag.beatId) ? flag.beatId : null,
          flag.kind ?? 'flag',
          flag.comment,
        ]
      );
    }
    // A re-voiced or translated version has its source's board, so what is still open on
    // the source is still open here: otherwise voicing a flagged lesson would clear its flags.
    if (job.kind !== 'generate' && job.source_version_id) {
      const carried = await client.query<{ scene_id: string | null; beat_id: string | null; reviewer_id: string | null; kind: string; comment: string }>(
        `SELECT scene_id, beat_id, reviewer_id, kind, comment FROM lessons.reviews
          WHERE version_id = $1 AND status = 'open' AND kind IN ('flag', 'comment')
          ORDER BY created_at LIMIT ${COMPLETE_MAX_FLAGS}`,
        [job.source_version_id]
      );
      for (const row of carried.rows) {
        await client.query(
          `INSERT INTO lessons.reviews (id, version_id, scene_id, beat_id, reviewer_id, kind, comment) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            crypto.randomUUID(),
            reserved.id,
            row.scene_id && sceneIds.has(row.scene_id) ? row.scene_id : null,
            row.beat_id && beatIds.has(row.beat_id) ? row.beat_id : null,
            row.reviewer_id,
            row.kind,
            row.comment,
          ]
        );
      }
    }
    await client.query(
      `UPDATE lessons.generation_jobs
          SET status = 'succeeded', stage = 'done', cost = COALESCE($2::jsonb, cost), finished_at = now(), lease_until = NULL, updated_at = now()
        WHERE id = $1`,
      [job.id, action.cost ? JSON.stringify(action.cost) : null]
    );
    await client.query(`UPDATE lessons.lessons SET updated_at = now() WHERE id = $1`, [job.lesson_id]);
    await client.query('COMMIT');
    await audit(job.created_by, 'lesson.version.generated', reserved.id, {
      jobId: job.id,
      kind: job.kind,
      durationMs,
      flags: action.flags?.length ?? 0,
      scenesVoiced: Object.keys(audio).length,
    });
    return NextResponse.json({ ok: true, versionId: reserved.id });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
