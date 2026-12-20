/**
 * The lesson authoring pipeline's jobs against a real Postgres
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3): creating a job reserves a draft
 * version; a claim gives the run a lease; the worker's callbacks are checked
 * against the current run; a completed job leaves a version in review with its
 * flags; failure, cancel, retry, the daily limit and the drain.
 *
 * Needs USER_DATABASE_URL (and OGCODE_DATABASE_URL, same DB) pointing at a
 * THROWAWAY database: it ends by running both rollbacks, which drop the
 * `lessons` schema. Run WITHOUT --conditions=react-server:
 *
 *   USER_DATABASE_URL=… OGCODE_DATABASE_URL=… \
 *   npx tsx --test --test-concurrency=1 tests/integration/lesson-jobs.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ensureUserSchema } from '@/server/db-users';
import { ensureLessonsSchema } from '@/server/lessons/schema';
import { LessonError } from '@/server/lessons/store';
import { getUserPostgresPool } from '@/server/user-postgres';

import { dbConfigured, makeId } from './_db';

const root = process.cwd();
const skip = dbConfigured() ? false : 'USER_DATABASE_URL not set';
const adminId = makeId('user_lesson_jobs_admin');
const fixture = () =>
  JSON.parse(readFileSync(join(root, 'src/lib/lesson/schema/fixtures/projectile-two-motions.en.json'), 'utf8')) as Record<string, unknown>;

function pool() {
  const p = getUserPostgresPool();
  if (!p) throw new Error('no pool');
  return p;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LessonError, `expected LessonError ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected ${code}`);
}

test('lesson jobs end to end on a throwaway DB', { skip }, async () => {
  const env = process.env as Record<string, string | undefined>;
  delete env.LESSON_WORKER_URL; // no worker: jobs stay queued, nothing is sent anywhere
  delete env.LESSON_DAILY_JOB_LIMIT;
  const admin = await import('@/server/lessons/admin');
  const jobs = await import('@/server/lessons/jobs');
  const { handleWorkerAction } = await import('@/server/lessons/worker-api');

  await ensureUserSchema();
  // Start clean even after an earlier run that stopped half-way (the rollbacks are idempotent).
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261220_lessons_jobs.rollback.sql'), 'utf8'));
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8'));
  await ensureLessonsSchema();
  const ledger = await pool().query(`SELECT id FROM app.migrations WHERE id IN ('20261215_lessons_core', '20261220_lessons_jobs') ORDER BY id`);
  assert.equal(ledger.rowCount, 2, 'both migrations recorded');
  await pool().query(
    `INSERT INTO origin_users (id, name, email, role, password_hash) VALUES ($1, 'Admin', $2, 'admin', 'x') ON CONFLICT (id) DO NOTHING`,
    [adminId, `${adminId}@example.test`]
  );

  const call = async (body: Record<string, unknown>) => {
    const res = await handleWorkerAction(body);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const callCode = async (body: Record<string, unknown>) => {
    try {
      await handleWorkerAction(body);
    } catch (error) {
      if (error instanceof LessonError) return { status: error.status, code: error.code };
      throw error;
    }
    return { status: 200, code: 'ok' };
  };

  // ── Creating a job reserves the lesson, a draft version and the narration prefix ──
  await expectCode(admin.generateLesson(adminId, { syllabusKey: 'c99.nothing' }), 'invalid_chapter');
  const started = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Projectile motion', focus: 'Projectile motion' });
  assert.equal(started.lesson.slug, 'projectile-motion');
  assert.equal(started.lesson.status, 'draft');
  assert.ok(started.lesson.examTags.includes('JEE'), 'exam tags come from the syllabus chapter');
  assert.equal(started.job.status, 'queued');
  assert.equal(started.job.kind, 'generate');
  const jobId = started.job.id;
  const versionId = started.job.versionId as string;
  const draft = await pool().query(`SELECT version, status, audio_prefix, board_script FROM lessons.lesson_versions WHERE id = $1`, [versionId]);
  assert.equal(draft.rows[0].status, 'draft');
  assert.equal(draft.rows[0].version, 1);
  assert.deepEqual(draft.rows[0].board_script, { pending: true });
  const prefix = draft.rows[0].audio_prefix as string;
  assert.equal(prefix, `lessons/${started.lesson.id}/v1/en-IN/audio/`);
  await expectCode(admin.getVersionForAdmin(versionId), 'still_generating');
  // A second lesson with the same title gets its own slug.
  const twin = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Projectile motion' });
  assert.equal(twin.lesson.slug, 'projectile-motion-2');
  await jobs.cancelJob(twin.job.id);

  // ── Dispatch: a claim, then the job sent to the worker with everything it needs ──
  let sent: Record<string, unknown> | null = null;
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ status: 'succeeded' }), { status: 200 });
  }) as typeof fetch;
  const dispatched = await jobs.dispatchJob(jobId, { env: { LESSON_WORKER_URL: 'https://worker.example', LESSON_WORKER_TOKEN: 't' }, fetchImpl: fakeFetch });
  assert.equal(dispatched.kind, 'accepted');
  const payload = sent as unknown as { runId: string; kind: string; lesson: { slug: string; chapterName: string }; version: { audioPrefix: string; version: number }; input: { focus: string; sources: unknown } };
  assert.ok(payload);
  assert.equal(payload.kind, 'generate');
  assert.equal(payload.lesson.slug, 'projectile-motion');
  assert.equal(payload.lesson.chapterName, 'Motion in a Plane');
  assert.equal(payload.version.audioPrefix, prefix);
  assert.equal(payload.input.focus, 'Projectile motion');
  assert.deepEqual((sent as unknown as { costSoFar: unknown }).costSoFar, {}, 'a first run starts with nothing spent');
  const runId = payload.runId;
  // A claim while the lease is live wins nothing.
  assert.equal(await jobs.claimJob(jobId), null);
  assert.equal((await jobs.dispatchJob(jobId, { env: { LESSON_WORKER_URL: 'https://worker.example', LESSON_WORKER_TOKEN: 't' }, fetchImpl: fakeFetch })).kind, 'skipped');

  // ── Callbacks: only the current run may report ──
  const staleRun = '0b0e2c1e-9999-4999-8999-999999999999';
  assert.deepEqual(await callCode({ action: 'checkpoint', jobId, runId: staleRun, stage: 'planned', artifacts: {} }), { status: 409, code: 'stale_run' });
  assert.deepEqual(await callCode({ action: 'checkpoint', jobId, runId }), { status: 400, code: 'invalid_body' });
  const validated = await call({ action: 'validate', jobId, runId, script: fixture(), profile: 'lesson' });
  assert.equal(validated.body.ok, true);
  const broken = { ...fixture(), scenes: [] };
  const refused = await call({ action: 'validate', jobId, runId, script: broken, profile: 'lesson' });
  assert.equal(refused.body.ok, false);

  await call({ action: 'checkpoint', jobId, runId, stage: 'planned', artifacts: { plan: { title: 'P' } }, cost: { inputTokens: 100, outputTokens: 20, calls: 1 } });
  await call({ action: 'checkpoint', jobId, runId, stage: 'writing', artifacts: { scenes: { s1: {} } } });
  const afterCheckpoints = await jobs.findJob(jobId);
  assert.equal(afterCheckpoints?.stage, 'writing');
  assert.deepEqual(afterCheckpoints?.artifacts, { plan: { title: 'P' }, scenes: { s1: {} } }, 'checkpoints merge');
  assert.deepEqual(afterCheckpoints?.cost, { inputTokens: 100, outputTokens: 20, calls: 1 });

  // ── Complete: audio outside the version's prefix is refused, the run stays open ──
  const timings = { s2: { s2b1: { startMs: 0, durationMs: 6000, marks: { m1: 2500 } }, s2b2: { startMs: 6300, durationMs: 7000, marks: { m1: 3000 } } } };
  const outside = await callCode({ action: 'complete', jobId, runId, script: fixture(), timings, audio: { s2: { key: 'music/tracks/x.mp3' } } });
  assert.deepEqual(outside, { status: 400, code: 'invalid_audio' });
  const done = await call({
    action: 'complete',
    jobId,
    runId,
    // The worker cannot rename the lesson or renumber the version: these are overridden.
    script: { ...fixture(), lesson_id: 'someone-else', version: 42 },
    timings,
    audio: { s2: { key: `${prefix}s2.mp3`, bytes: 12345 }, s1: { key: `${prefix}s1.m4a` } },
    warnings: ['Numbers were not re-computed: the grader service is not configured for the lesson worker.'],
    flags: [
      { sceneId: 's3', beatId: 's3b3', kind: 'flag', comment: 'Review: check g' },
      { sceneId: 'nope', beatId: 'nope', kind: 'comment', comment: 'A note about nothing in particular' },
    ],
    cost: { inputTokens: 5000, outputTokens: 900, ttsCharacters: 7000, calls: 14 },
    modelInfo: { author: 'gemini-x', tts: 'en-IN-Neural2-D' },
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.versionId, versionId);
  const finished = await jobs.findJob(jobId);
  assert.equal(finished?.status, 'succeeded');
  assert.equal(finished?.stage, 'done');
  const version = await pool().query(`SELECT status, board_script, timings, audio, validation, duration_ms FROM lessons.lesson_versions WHERE id = $1`, [versionId]);
  const row = version.rows[0];
  assert.equal(row.status, 'review');
  assert.equal(row.board_script.lesson_id, 'projectile-motion');
  assert.equal(row.board_script.version, 1);
  assert.equal(row.timings.s2.s2b2.startMs, 6300);
  assert.deepEqual(Object.keys(row.audio).sort(), ['s1', 's2']);
  assert.ok(row.duration_ms > 300_000);
  assert.ok((row.validation as Array<{ code: string }>).some((i) => i.code === 'pipeline'));
  const flags = await pool().query(`SELECT scene_id, beat_id, kind, reviewer_id, status FROM lessons.reviews WHERE version_id = $1 ORDER BY kind`, [versionId]);
  assert.deepEqual(flags.rows, [
    { scene_id: null, beat_id: null, kind: 'comment', reviewer_id: null, status: 'open' },
    { scene_id: 's3', beat_id: 's3b3', kind: 'flag', reviewer_id: null, status: 'open' },
  ]);
  // The run is over: any more callbacks from it are stale.
  assert.deepEqual(await callCode({ action: 'checkpoint', jobId, runId, stage: 'late' }), { status: 409, code: 'stale_run' });
  // The pipeline's flag blocks approval until a teacher resolves it.
  await expectCode(admin.approveVersion(adminId, versionId), 'open_flags');
  const detail = await admin.getVersionForAdmin(versionId);
  assert.equal(detail.manifest.timings.s2.s2b1.startMs, 0);
  for (const review of detail.reviews.filter((r) => r.kind === 'flag')) await admin.resolveComment(adminId, review.id);
  await admin.approveVersion(adminId, versionId);
  const published = await admin.publishApprovedVersion(adminId, versionId);
  assert.equal(published.lesson.status, 'published');

  // ── Revoice from the published version: fail, retry, cancel ──
  const revoice = await admin.revoiceVersion(adminId, versionId);
  assert.equal(revoice.job.kind, 'revoice');
  const v2 = revoice.job.versionId as string;
  const claimed = await jobs.claimJob(revoice.job.id);
  assert.ok(claimed?.run_id);
  const spent = { inputTokens: 56_350, outputTokens: 900, calls: 12 };
  await call({ action: 'fail', jobId: revoice.job.id, runId: claimed.run_id, code: 'tts_failed', detail: 'Google TTS refused the voice.', cost: spent });
  assert.equal((await jobs.findJob(revoice.job.id))?.status, 'failed');
  assert.equal((await pool().query(`SELECT status FROM lessons.lesson_versions WHERE id = $1`, [v2])).rows[0].status, 'rejected');
  await expectCode(admin.getVersionForAdmin(v2), 'still_generating');
  const retried = await admin.retryJobForAdmin(adminId, revoice.job.id);
  // The retry's run is told what the failed run spent, so its reports add to it instead of erasing it.
  const retryPayload = await jobs.jobPayload((await jobs.findJob(revoice.job.id))!);
  assert.deepEqual(retryPayload.costSoFar, spent);
  assert.equal(retried.job.status, 'queued');
  assert.equal(retried.job.attempts, 0);
  assert.equal((await pool().query(`SELECT status FROM lessons.lesson_versions WHERE id = $1`, [v2])).rows[0].status, 'draft');
  await admin.cancelJobForAdmin(adminId, revoice.job.id);
  assert.equal((await jobs.findJob(revoice.job.id))?.status, 'cancelled');
  await expectCode(admin.cancelJobForAdmin(adminId, revoice.job.id), 'wrong_status');

  // A Hinglish variant needs an English source.
  const variant = await admin.makeVariant(adminId, versionId, { lang: 'hi-Latn' });
  assert.equal(variant.job.lang, 'hi-Latn');
  const v3 = await pool().query(`SELECT version, lang, audio_prefix FROM lessons.lesson_versions WHERE id = $1`, [variant.job.versionId]);
  assert.equal(v3.rows[0].version, 1, 'versions are numbered per language');
  assert.match(v3.rows[0].audio_prefix as string, /\/v1\/hi-Latn\/audio\/$/u);
  await expectCode(admin.makeVariant(adminId, versionId, { lang: 'fr' }), 'invalid_lang');

  // ── A rejected worker fails the job; a silent one is retried, then given up ──
  const rejectedJob = await admin.revoiceVersion(adminId, versionId);
  const rejected = await jobs.dispatchJob(rejectedJob.job.id, {
    env: { LESSON_WORKER_URL: 'https://worker.example', LESSON_WORKER_TOKEN: 't' },
    fetchImpl: (async () => new Response('no', { status: 401 })) as typeof fetch,
  });
  assert.equal(rejected.kind, 'rejected');
  assert.equal((await jobs.findJob(rejectedJob.job.id))?.error_code, 'worker_rejected');

  await pool().query(`UPDATE lessons.generation_jobs SET status = 'processing', attempts = 3, lease_until = now() - interval '1 minute' WHERE id = $1`, [variant.job.id]);
  const drained = await jobs.drainJobs({});
  assert.deepEqual(drained.expired, [variant.job.id]);
  assert.equal(drained.skipped, 'not_configured');
  assert.equal((await jobs.findJob(variant.job.id))?.error_code, 'worker_unavailable');

  // ── The daily limit ──
  env.LESSON_DAILY_JOB_LIMIT = '1';
  await expectCode(admin.revoiceVersion(adminId, versionId), 'daily_limit');
  delete env.LESSON_DAILY_JOB_LIMIT;

  const listed = await admin.listJobsForAdmin();
  assert.ok(listed.jobs.length >= 5);
  assert.equal(listed.workerConfigured, false);
  assert.equal(listed.jobs.find((j) => j.id === jobId)?.cost.ttsCharacters, 7000);

  // ── Both rollbacks drop exactly what the migrations made ──
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261220_lessons_jobs.rollback.sql'), 'utf8'));
  assert.equal((await pool().query(`SELECT to_regclass('lessons.generation_jobs') AS t`)).rows[0].t, null);
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8'));
  assert.equal((await pool().query(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'lessons'`)).rowCount, 0);
  await pool().query(`DELETE FROM origin_users WHERE id = $1`, [adminId]);
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
});
