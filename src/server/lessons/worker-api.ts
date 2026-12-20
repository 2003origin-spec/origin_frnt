/**
 * Lesson explainer — what the authoring worker reports back
 * (allmd/LESSON_EXPLAINER_PLAN.md §6 "Internal", §7 Phase 3).
 *
 *   POST /api/internal/lessons/worker   Authorization: Bearer <LESSON_WORKER_TOKEN>
 *     { action: "validate",   jobId, runId, script, profile }            → { ok, issues }
 *     { action: "checkpoint", jobId, runId, stage, artifacts?, cost? }   → { ok: true }
 *     { action: "complete",   jobId, runId, script, timings, audio, warnings?, flags?, cost?, modelInfo? }
 *                                                                        → { ok: true, versionId }
 *     { action: "fail",       jobId, runId, code, detail, cost? }        → { ok: true }
 *
 * One exact path, public at the edge like the log-drain receiver, so the
 * worker never holds INTERNAL_CRON_TOKEN; this handler checks its own token.
 * Every action names the job and the run it belongs to: a run that is not the
 * job's current one gets 409 `stale_run` and must stop.
 *
 * "valid" here means what it means for an import: the same checks, the same
 * KaTeX build the player uses.
 */

import { timingSafeEqual } from 'node:crypto';

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { idSchema } from '@/lib/lesson/board-script';
import { parseBoardScript, type ScriptIssue } from '@/lib/lesson/board-script-check';
import { LESSON_AUDIO_EXTENSIONS, isLessonAudioKey } from '@/lib/lesson/lesson-api';
import { buildTimeMap, buildTimelines } from '@/lib/lesson/timeline';
import { recordAuditEvent } from '@/server/workspaces/audit';

import { JOB_COLUMNS, JOB_LEASE_MINUTES, failJob, type JobRow } from './jobs';
import { LessonError, lessonsDb } from './store';
import { checkTimings, timingsSchema } from './timings-input';

export const WORKER_BODY_MAX_BYTES = 3_000_000;

export function workerTokenMatches(header: string | null, env: Record<string, string | undefined> = process.env): boolean {
  const expected = env.LESSON_WORKER_TOKEN?.trim();
  if (!expected || !header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7).trim());
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const runSchema = z.object({ jobId: z.string().uuid(), runId: z.string().uuid() });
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
  runSchema.extend({ action: z.literal('validate'), script: z.unknown(), profile: z.enum(['lesson', 'fragment']) }),
  runSchema.extend({
    action: z.literal('checkpoint'),
    stage: z.string().min(1).max(40),
    artifacts: z.record(z.string(), z.unknown()).optional(),
    cost: costSchema.optional(),
  }),
  runSchema.extend({
    action: z.literal('complete'),
    script: z.unknown(),
    timings: z.unknown().optional(),
    audio: audioSchema.optional(),
    warnings: z.array(z.string().min(1).max(500)).max(100).optional(),
    flags: z.array(flagSchema).max(200).optional(),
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

function issuesOnly(issues: ScriptIssue[]) {
  return issues.slice(0, 80).map(({ level, code, path, message }) => ({ level, code, path, message }));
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
  if (!parsed.success) throw new LessonError(400, 'invalid_body', parsed.error.issues[0]?.message ?? 'Invalid body.');
  const action = parsed.data;
  const db = await lessonsDb();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const job = await currentRun(client as never, action.jobId, action.runId);

    if (action.action === 'validate') {
      await client.query('COMMIT');
      const checked = parseBoardScript(action.script, action.profile);
      return NextResponse.json(checked.ok ? { ok: true, issues: issuesOnly(checked.warnings) } : { ok: false, issues: issuesOnly(checked.issues) });
    }

    if (action.action === 'checkpoint') {
      await client.query(
        `UPDATE lessons.generation_jobs
            SET stage = $2, artifacts = artifacts || $3::jsonb, cost = COALESCE($4::jsonb, cost),
                lease_until = now() + make_interval(mins => $5), updated_at = now()
          WHERE id = $1`,
        [job.id, action.stage, JSON.stringify(action.artifacts ?? {}), action.cost ? JSON.stringify(action.cost) : null, JOB_LEASE_MINUTES]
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
      await failJob(job.id, 'invalid_script', `The finished script failed the lesson checks: ${checked.issues.slice(0, 3).map((i) => i.message).join(' ')}`, action.runId);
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
