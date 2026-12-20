/**
 * The lesson authoring pipeline's jobs against a real Postgres
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 3): creating a job reserves a draft
 * version; a claim gives the run a lease; the worker's callbacks are checked
 * against the current run; a completed job leaves a version in review with its
 * flags; failure, cancel, retry, the daily limit and the drain. The second test
 * is a job that runs in parts (plan §17): yield, heartbeats, attempts that start
 * again on progress, the limit on runs, a worker that refuses, mending on validate.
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
  const ledger = await pool().query(`SELECT id FROM app.migrations WHERE id IN ('20261215_lessons_core', '20261220_lessons_jobs', '20261221_lessons_job_steps') ORDER BY id`);
  assert.equal(ledger.rowCount, 3, 'all three migrations recorded');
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

test('a long job runs in parts: yield, heartbeats, progress, refusals, mending', { skip }, async () => {
  const env = process.env as Record<string, string | undefined>;
  delete env.LESSON_WORKER_URL; // a yield's own dispatch then finds no worker and sends nothing
  delete env.LESSON_DAILY_JOB_LIMIT;
  const admin = await import('@/server/lessons/admin');
  const jobs = await import('@/server/lessons/jobs');
  const { handleWorkerAction } = await import('@/server/lessons/worker-api');
  const worker = { LESSON_WORKER_URL: 'https://worker.example', LESSON_WORKER_TOKEN: 't' };

  await ensureUserSchema();
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261221_lessons_job_steps.rollback.sql'), 'utf8'));
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261220_lessons_jobs.rollback.sql'), 'utf8'));
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8'));
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
  await ensureLessonsSchema();
  // Safe to run on every start, also on a table that already has the column.
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
  await ensureLessonsSchema();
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
  const row = async (id: string) => {
    const job = await jobs.findJob(id);
    assert.ok(job);
    return job;
  };
  const leaseMinutes = async (id: string) =>
    Number((await pool().query(`SELECT extract(epoch FROM lease_until - now()) / 60 AS m FROM lessons.generation_jobs WHERE id = $1`, [id])).rows[0].m);
  const answering = (body: string, status = 200) => {
    const seen: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(body, { status });
    }) as typeof fetch;
    return { seen, fetchImpl };
  };

  // ── A lesson of a chosen length ──
  await expectCode(admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Long', minutes: 45 }), 'invalid_minutes');
  await expectCode(admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Long', minutes: '30' }), 'invalid_minutes');
  const started = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Coulomb in thirty minutes', minutes: 30 });
  const jobId = started.job.id;
  assert.equal(started.job.targetMinutes, 30);
  assert.equal((await row(jobId)).input.targetMinutes, 30);
  const usual = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'The usual length' });
  assert.equal(usual.job.targetMinutes, jobs.DEFAULT_TARGET_MINUTES);
  await jobs.cancelJob(usual.job.id);

  // ── The first part: the worker is told what this site can do and how long a part may run ──
  // The worker keeps its answer alive with spaces and ends it with the outcome.
  const first = answering(' \n \n \n{"status":"yielded"}');
  const dispatched = await jobs.dispatchJob(jobId, { env: worker, fetchImpl: first.fetchImpl });
  assert.deepEqual(dispatched, { kind: 'accepted', status: 200, worker: 'yielded' });
  const payload = first.seen[0] as { runId: string; features: unknown; budget: { sliceMs: number; step: number; maxSteps: number }; input: { targetMinutes: number } };
  assert.deepEqual(payload.features, { fix: true, yield: true, keepalive: true, heartbeat: true });
  assert.deepEqual(payload.budget, { sliceMs: 480_000, step: 1, maxSteps: jobs.JOB_MAX_STEPS }, 'a part ends five minutes inside the 13-minute wait');
  assert.equal(payload.input.targetMinutes, 30);
  assert.equal(jobs.sliceBudgetMs(60_000), 30_000, 'a short wait gives a part half of it');
  const run1 = payload.runId;
  assert.deepEqual([(await row(jobId)).attempts, (await row(jobId)).steps], [1, 1]);

  // ── Validate mends when asked, and counts as a sign of life ──
  const slips = fixture() as { scenes: Array<Record<string, unknown> & { beats: Array<{ ops: Array<Record<string, unknown>> }> }> };
  slips.scenes[0].goal = "the plan's goal, copied in";
  slips.scenes[1].beats[0].ops[0].at = 'm9';
  const plain = await call({ action: 'validate', jobId, runId: run1, script: slips, profile: 'lesson' });
  assert.equal(plain.body.ok, false);
  assert.equal(plain.body.script, undefined, 'a plain check sends nothing back');
  await pool().query(`UPDATE lessons.generation_jobs SET lease_until = now() + interval '1 minute' WHERE id = $1`, [jobId]);
  const mended = await call({ action: 'validate', jobId, runId: run1, script: slips, profile: 'lesson', fix: true });
  assert.equal(mended.body.ok, true);
  assert.deepEqual((mended.body.script as { scenes: unknown[] }).scenes[0], (fixture() as { scenes: unknown[] }).scenes[0]);
  assert.deepEqual((mended.body.notes as Array<{ code: string; level: string }>).map((note) => [note.level, note.code]), [['tidy', 'keys_removed'], ['tidy', 'at_fixed']]);
  assert.ok((await leaseMinutes(jobId)) > 14, 'validate renewed the lease');

  // ── A run that sends heartbeats holds a short lease; a run that was replaced is told to stop ──
  assert.deepEqual(await call({ action: 'heartbeat', jobId, runId: run1 }), { status: 200, body: { ok: true } });
  const short = await leaseMinutes(jobId);
  assert.ok(short > 3 && short <= jobs.JOB_HEARTBEAT_LEASE_MINUTES, `a heartbeat lease is short (${short})`);
  await call({ action: 'checkpoint', jobId, runId: run1, heartbeat: true, stage: 'sources', artifacts: { kb: '' } });
  assert.ok((await leaseMinutes(jobId)) <= jobs.JOB_HEARTBEAT_LEASE_MINUTES, 'and stays short across its checkpoints');
  assert.deepEqual(await callCode({ action: 'heartbeat', jobId, runId: '0b0e2c1e-9999-4999-8999-999999999999' }), { status: 409, code: 'stale_run' });

  // ── Progress starts the count of attempts again; a checkpoint that adds nothing does not ──
  await pool().query(`UPDATE lessons.generation_jobs SET attempts = 3 WHERE id = $1`, [jobId]);
  await call({ action: 'checkpoint', jobId, runId: run1, stage: 'sources', artifacts: { kb: '' } });
  assert.equal((await row(jobId)).attempts, 3, 'the same checkpoint again is not progress');
  await call({ action: 'checkpoint', jobId, runId: run1, stage: 'writing 1/16', artifacts: { scenes: { s1: { state: 'ready' } } }, cost: { inputTokens: 900, outputTokens: 100, calls: 2 } });
  assert.equal((await row(jobId)).attempts, 1, 'new work stored: this run is the first of a new count');

  // ── Yield: back to the queue with its work, its spend and its attempts restored ──
  assert.deepEqual(await callCode({ action: 'yield', jobId, runId: '0b0e2c1e-9999-4999-8999-999999999999' }), { status: 409, code: 'stale_run' });
  const yielded = await call({ action: 'yield', jobId, runId: run1, stage: 'writing 4/16', cost: { inputTokens: 4000, outputTokens: 700, calls: 9 } });
  assert.deepEqual(yielded.body, { ok: true, steps: 1 });
  const between = await row(jobId);
  assert.deepEqual([between.status, between.run_id, between.lease_until, between.attempts, between.steps, between.stage], ['queued', null, null, 0, 1, 'writing 4/16']);
  assert.deepEqual(between.cost, { inputTokens: 4000, outputTokens: 700, calls: 9 });
  assert.deepEqual(between.artifacts, { kb: '', scenes: { s1: { state: 'ready' } } });
  // The run that yielded is over: it cannot report again.
  assert.deepEqual(await callCode({ action: 'checkpoint', jobId, runId: run1, stage: 'late' }), { status: 409, code: 'stale_run' });

  // ── The next part gets the checkpoints and the spend so far ──
  const second = answering('{"status":"succeeded"}');
  assert.deepEqual(await jobs.dispatchJob(jobId, { env: worker, fetchImpl: second.fetchImpl }), { kind: 'accepted', status: 200, worker: 'succeeded' });
  const next = second.seen[0] as { runId: string; artifacts: unknown; costSoFar: unknown; budget: { step: number } };
  assert.notEqual(next.runId, run1);
  assert.deepEqual(next.artifacts, between.artifacts);
  assert.deepEqual(next.costSoFar, between.cost);
  assert.equal(next.budget.step, 2);
  const run2 = next.runId;
  assert.deepEqual([(await row(jobId)).attempts, (await row(jobId)).steps], [1, 2]);

  // A yield that asks to wait (a rate limit) leaves the next part to the cron.
  assert.equal((await call({ action: 'yield', jobId, runId: run2, wait: true })).body.ok, true);
  assert.equal((await row(jobId)).status, 'queued');

  // ── A job between two parts is never held back by the daily limit; a job not yet started is ──
  const waiting = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Not started yet' });
  await pool().query(`UPDATE lessons.generation_jobs SET updated_at = now() - interval '5 minutes' WHERE id IN ($1, $2)`, [jobId, waiting.job.id]);
  const limited = await jobs.drainJobs({ ...worker, LESSON_DAILY_JOB_LIMIT: '1', LESSON_MAX_CONCURRENT_JOBS: '5' });
  assert.deepEqual(limited.dispatched, [jobId], 'the job under way goes on; the new one waits for tomorrow');
  await jobs.cancelJob(waiting.job.id);
  await new Promise((resolve) => setTimeout(resolve, 50)); // the drain's own dispatch finds no worker in the real env

  // ── A job that has had every run it may have is stopped, with its work kept ──
  await pool().query(`UPDATE lessons.generation_jobs SET status = 'queued', run_id = NULL, lease_until = NULL, steps = $2, updated_at = now() - interval '5 minutes' WHERE id = $1`, [jobId, jobs.JOB_MAX_STEPS]);
  assert.equal(await jobs.claimJob(jobId), null, 'no run left to give');
  const spentAll = await jobs.drainJobs({});
  assert.deepEqual(spentAll.expired, [jobId]);
  const stopped = await row(jobId);
  assert.deepEqual([stopped.status, stopped.error_code], ['failed', 'too_many_steps']);
  assert.deepEqual(stopped.artifacts, between.artifacts, 'what it wrote is still there');
  const again = await admin.retryJobForAdmin(adminId, jobId);
  assert.deepEqual([again.job.status, again.job.attempts, again.job.steps], ['queued', 0, 0], '“Try again” gives it a full set of runs');

  // The same limit, met by the run itself: its yield is refused and the job is stopped.
  const last = await jobs.claimJob(jobId);
  assert.ok(last?.run_id);
  await pool().query(`UPDATE lessons.generation_jobs SET steps = $2 WHERE id = $1`, [jobId, jobs.JOB_MAX_STEPS]);
  assert.deepEqual(await callCode({ action: 'yield', jobId, runId: last.run_id }), { status: 409, code: 'stale_run' });
  assert.equal((await row(jobId)).error_code, 'too_many_steps');

  // ── A worker that will not take the job ──
  // Missing a setting: sending again cannot help, so the job says what is missing at once.
  const unready = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'No key' });
  const noKey = await jobs.dispatchJob(unready.job.id, { env: worker, fetchImpl: answering('{"detail":"GEMINI_API_KEY is not configured."}', 503).fetchImpl });
  assert.deepEqual(noKey, { kind: 'rejected', status: 503 });
  const told = await row(unready.job.id);
  assert.deepEqual([told.status, told.error_code], ['failed', 'worker_not_ready']);
  assert.match(told.error_detail ?? '', /GEMINI_API_KEY is not configured/u);

  // Busy or starting: the claim is given back at once, not held for a whole lease.
  const busy = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Busy worker' });
  for (const attempt of [1, 2, 3]) {
    const outcome = await jobs.dispatchJob(busy.job.id, { env: worker, fetchImpl: answering('Service Unavailable', 503).fetchImpl });
    assert.deepEqual(outcome, { kind: 'released', status: 503 });
    const freed = await row(busy.job.id);
    assert.deepEqual([freed.status, freed.run_id, freed.lease_until, freed.attempts], ['queued', null, null, attempt]);
  }
  assert.equal((await jobs.dispatchJob(busy.job.id, { env: worker, fetchImpl: answering('{}').fetchImpl })).kind, 'skipped', 'three refusals in a row: no fourth try');
  await pool().query(`UPDATE lessons.generation_jobs SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [busy.job.id]);
  assert.deepEqual((await jobs.drainJobs({})).expired, [busy.job.id]);
  assert.equal((await row(busy.job.id)).error_code, 'worker_unavailable');

  // An answer that never comes leaves the run alone: it may still be working, and its lease decides.
  const silent = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Silent worker' });
  const hung = await jobs.dispatchJob(silent.job.id, {
    env: worker,
    fetchImpl: (async () => {
      throw new Error('fetch failed');
    }) as typeof fetch,
  });
  assert.deepEqual(hung, { kind: 'retry' });
  assert.equal((await row(silent.job.id)).status, 'processing');
  await jobs.cancelJob(silent.job.id);

  // ── The jobs list reads what it shows, not every job's lesson and sources ──
  const listed = await jobs.listJobs(60);
  assert.ok(listed.length >= 5);
  for (const item of listed) {
    assert.equal('input' in item, false);
    assert.equal('artifacts' in item, false);
  }
  assert.equal(listed.find((item) => item.id === jobId)?.target_minutes, 30);
  const view = (await admin.listJobsForAdmin()).jobs.find((item) => item.id === jobId);
  assert.deepEqual([view?.targetMinutes, view?.steps, typeof view?.updatedAt], [30, jobs.JOB_MAX_STEPS, 'string']);

  // ── Complete: a voiced or translated version carries over what is still open on its source ──
  const lesson = await admin.generateLesson(adminId, { syllabusKey: 'c11.physics.motion-in-a-plane', title: 'Flags carry over' });
  const base = await jobs.claimJob(lesson.job.id);
  assert.ok(base?.run_id);
  const prefix = (await pool().query(`SELECT audio_prefix FROM lessons.lesson_versions WHERE id = $1`, [lesson.job.versionId])).rows[0].audio_prefix as string;
  const complete = (id: string, runId: string, extra: Record<string, unknown> = {}) => call({ action: 'complete', jobId: id, runId, script: fixture(), ...extra });

  // Longer than a lesson's length can be stored: said plainly, not a database error.
  const mainIds = (fixture() as { scenes: Array<{ id: string; kind: string; beats: Array<{ id: string }> }> }).scenes.filter((scene) => scene.kind !== 'remediation');
  const endless = Object.fromEntries(mainIds.map((scene) => [scene.id, { [scene.beats[scene.beats.length - 1].id]: { startMs: 600_000, durationMs: 60_000, marks: {} } }]));
  const tooLong = await complete(lesson.job.id, base.run_id, { timings: endless });
  assert.equal(tooLong.status, 422);
  assert.deepEqual([(await row(lesson.job.id)).status, (await row(lesson.job.id)).error_code], ['failed', 'too_long']);
  await admin.retryJobForAdmin(adminId, lesson.job.id);
  const base2 = await jobs.claimJob(lesson.job.id);
  assert.ok(base2?.run_id);

  const stored = await complete(lesson.job.id, base2.run_id, {
    audio: { s1: { key: `${prefix}s1.mp3`, bytes: 10 } },
    flags: [
      { sceneId: 's3', beatId: 's3b3', kind: 'flag', comment: 'Number not confirmed: check g' },
      { sceneId: 's2', beatId: 's2b1', kind: 'comment', comment: 'Put right automatically: the board was cleared' },
    ],
  });
  assert.equal(stored.status, 200);
  const sourceVersion = lesson.job.versionId as string;
  // A teacher resolves one, and adds a flag of their own.
  const detail = await admin.getVersionForAdmin(sourceVersion);
  await admin.resolveComment(adminId, detail.reviews.find((review) => review.kind === 'comment')!.id);
  await admin.addComment(adminId, sourceVersion, { sceneId: 's4', beatId: 's4b1', kind: 'flag', comment: 'The diagram is upside down' });

  const revoice = await admin.revoiceVersion(adminId, sourceVersion);
  const voicing = await jobs.claimJob(revoice.job.id);
  assert.ok(voicing?.run_id);
  const voicedDone = await complete(revoice.job.id, voicing.run_id, { flags: [{ sceneId: 's1', beatId: null, kind: 'flag', comment: 'This scene has no narration' }] });
  assert.equal(voicedDone.status, 200);
  const carried = await pool().query(`SELECT scene_id, kind, comment, reviewer_id FROM lessons.reviews WHERE version_id = $1 ORDER BY comment`, [revoice.job.versionId]);
  assert.deepEqual(carried.rows, [
    { scene_id: 's3', kind: 'flag', comment: 'Number not confirmed: check g', reviewer_id: null },
    { scene_id: 's4', kind: 'flag', comment: 'The diagram is upside down', reviewer_id: adminId },
    { scene_id: 's1', kind: 'flag', comment: 'This scene has no narration', reviewer_id: null },
  ]);
  await expectCode(admin.approveVersion(adminId, revoice.job.versionId as string), 'open_flags');

  // ── The rollbacks, newest first, leave nothing behind ──
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261221_lessons_job_steps.rollback.sql'), 'utf8'));
  assert.equal((await pool().query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'lessons' AND table_name = 'generation_jobs' AND column_name = 'steps'`)).rowCount, 0);
  assert.equal((await pool().query(`SELECT 1 FROM app.migrations WHERE id = '20261221_lessons_job_steps'`)).rowCount, 0);
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261220_lessons_jobs.rollback.sql'), 'utf8'));
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8'));
  // The steps rollback is safe on a database that no longer has the table.
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261221_lessons_job_steps.rollback.sql'), 'utf8'));
  assert.equal((await pool().query(`SELECT 1 FROM information_schema.schemata WHERE schema_name = 'lessons'`)).rowCount, 0);
  await pool().query(`DELETE FROM origin_users WHERE id = $1`, [adminId]);
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
});
