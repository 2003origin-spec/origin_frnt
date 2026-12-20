/**
 * Live board answers, the site's side, against a real Postgres
 * (allmd/LESSON_EXPLAINER_PLAN.md §7 Phase 4): the context packet is built from
 * the stored, published script (never from the browser), a doubt is recorded
 * where it was asked, and a bank question's answer stays hidden until the
 * student has tried it.
 *
 * Needs USER_DATABASE_URL (and OGCODE_DATABASE_URL, same DB) pointing at a
 * THROWAWAY database: it ends by running both lessons rollbacks. Run WITHOUT
 * --conditions=react-server:
 *
 *   USER_DATABASE_URL=… OGCODE_DATABASE_URL=… \
 *   npx tsx --test --test-concurrency=1 tests/integration/lesson-explain.test.ts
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
const adminId = makeId('user_explain_admin');
const studentId = makeId('user_explain_student');
const fixture = () =>
  JSON.parse(
    readFileSync(join(root, 'src/lib/lesson/schema/fixtures/projectile-two-motions.en.json'), 'utf8')
  ) as Record<string, unknown>;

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

test('live board answers: context, refusals and the bank rules on a throwaway DB', { skip }, async () => {
  const env = process.env as Record<string, string | undefined>;
  const admin = await import('@/server/lessons/admin');
  const context = await import('@/server/lessons/explain-context');
  const { prepareExplain } = await import('@/server/lessons/explain-proxy');

  await ensureUserSchema();
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261220_lessons_jobs.rollback.sql'), 'utf8'));
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8'));
  await ensureLessonsSchema();
  for (const [id, role] of [
    [adminId, 'admin'],
    [studentId, 'student'],
  ] as const) {
    await pool().query(
      `INSERT INTO origin_users (id, name, email, role, password_hash) VALUES ($1, $1, $2, $3, 'x') ON CONFLICT (id) DO NOTHING`,
      [id, `${id}@example.test`, role]
    );
  }
  const student = { userId: studentId, role: 'student' };

  // A published lesson, with real timings for its first beat.
  const imported = await admin.importLesson(adminId, {
    script: fixture(),
    timings: { s2: { s2b1: { durationMs: 6000, marks: { m1: 2500 } } } },
  });
  const versionId = imported.version.id;

  // Not published yet: nobody can ask about it.
  await expectCode(
    context.buildDoubtPayload(student, { versionId, sceneId: 's2', tMs: 1000, question: 'Why?' }),
    'not_found'
  );
  await admin.approveVersion(adminId, versionId);
  await admin.publishApprovedVersion(adminId, versionId);

  // ── The board as it stood, built here from the stored script ──
  const late = await context.buildDoubtPayload(student, {
    versionId,
    sceneId: 's2',
    tMs: 9_999_999,
    question: 'Why is the vertical speed zero at the top?',
  });
  assert.equal(late.mode, 'doubt');
  assert.equal(late.lang, 'en-IN');
  const lesson = late.context.lesson!;
  assert.equal(lesson.title, imported.lesson.title);
  assert.equal(lesson.chapterName, 'Motion in a Plane');
  assert.ok(lesson.tMs < 9_999_999, 'the moment is clamped to the scene');
  assert.ok(lesson.board.length > 0, 'what is on the board at the end of the scene');
  assert.ok(lesson.narration.length > 0);

  const early = await context.buildDoubtPayload(student, {
    versionId,
    sceneId: 's2',
    tMs: 0,
    question: 'Already lost',
  });
  assert.ok(early.context.lesson!.board.length < lesson.board.length, 'less is on the board at the start');
  assert.ok(early.context.lesson!.narration.length <= lesson.narration.length);

  // Each doubt is recorded where it was asked (the question text stays with origin-ai).
  const doubts = await pool().query(
    `SELECT scene_id, payload FROM lessons.events WHERE user_id = $1 AND kind = 'doubt' ORDER BY created_at`,
    [studentId]
  );
  assert.equal(doubts.rowCount, 2);
  assert.equal(doubts.rows[0].scene_id, 's2');
  assert.deepEqual(Object.keys(doubts.rows[0].payload), ['tMs']);

  await expectCode(
    context.buildDoubtPayload(student, { versionId, sceneId: 'zz', tMs: 0, question: 'q' }),
    'invalid_scene'
  );
  await expectCode(
    context.buildDoubtPayload(student, {
      versionId: '0b0e2c1e-9999-4999-8999-999999999999',
      sceneId: 's2',
      tMs: 0,
      question: 'q',
    }),
    'not_found'
  );

  // ── The gate in front of the proxy: flags, role, body ──
  const body = { versionId, sceneId: 's2', tMs: 1000, question: 'Why?' };
  const refused = async (result: Awaited<ReturnType<typeof prepareExplain>>) => {
    assert.equal(result.ok, false);
    if (result.ok) return null;
    return { status: result.response.status, ...((await result.response.json()) as { code: string }) };
  };
  assert.deepEqual(
    await refused(await prepareExplain('doubt', body, { id: adminId, role: 'admin' })),
    { status: 403, code: 'role', detail: 'Board answers are for students and teachers.' }
  );
  assert.equal(
    (await refused(await prepareExplain('doubt', { ...body, html: '<b>' }, { id: studentId, role: 'student' })))?.code,
    'invalid_body',
    'unknown keys are refused'
  );
  assert.equal(
    (await refused(await prepareExplain('doubt', { ...body, question: 'x'.repeat(1001) }, { id: studentId, role: 'student' })))?.code,
    'invalid_body'
  );
  env.TEACHER_LAUNCH_LESSON_DOUBTS = '0';
  assert.equal(
    (await refused(await prepareExplain('doubt', body, { id: studentId, role: 'student' })))?.status,
    404
  );
  delete env.TEACHER_LAUNCH_LESSON_DOUBTS;
  env.TEACHER_LAUNCH_LESSONS = '0';
  assert.equal(
    (await refused(await prepareExplain('doubt', body, { id: studentId, role: 'student' })))?.code,
    'feature_disabled',
    'doubts need lessons on too'
  );
  delete env.TEACHER_LAUNCH_LESSONS;
  const ready = await prepareExplain('doubt', body, { id: studentId, role: 'student' });
  assert.equal(ready.ok, true);

  // ── Ask mode and the bank: the answer is withheld until the student has tried ──
  const made = await pool().query(`SELECT to_regclass('ogcode_questions') IS NULL AS missing`);
  const createdBank = Boolean(made.rows[0].missing);
  if (createdBank) {
    await pool().query(`CREATE TABLE ogcode_questions (
      id TEXT PRIMARY KEY, source_index INTEGER NOT NULL UNIQUE, text TEXT NOT NULL, options JSONB,
      correct_option INTEGER, answer_text TEXT, explanation TEXT NOT NULL, subject TEXT NOT NULL,
      chapter TEXT NOT NULL, concept TEXT NOT NULL, difficulty TEXT NOT NULL, question_type TEXT NOT NULL)`);
    await pool().query(`CREATE TABLE IF NOT EXISTS ogcode_question_progress (
      user_id TEXT NOT NULL, question_id TEXT NOT NULL, total_attempts INTEGER NOT NULL DEFAULT 0,
      attempted BOOLEAN NOT NULL DEFAULT FALSE, answer_revealed BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (user_id, question_id))`);
  }
  const qid = makeId('q');
  await pool().query(
    `INSERT INTO ogcode_questions (id, source_index, text, options, correct_option, answer_text, explanation,
                                   subject, chapter, concept, difficulty, question_type)
     VALUES ($1, $2, 'A ball is thrown at 20 m/s at 30°. Find its time of flight.', '["1 s", {"text": "2 s"}, "3 s"]', 1, NULL,
             'T = 2u sin θ / g = 2 s', 'physics', 'Motion in a Plane', 'Projectile motion', 'easy', 'mcq')`,
    [qid, 900_000_000 + Math.floor(Math.random() * 1_000_000)]
  );

  const free = await context.buildAskPayload(student, { mode: 'teach', question: 'Teach me' });
  assert.deepEqual(free.context, {}, 'a typed problem has no stored context');

  await expectCode(
    context.buildAskPayload(student, { mode: 'solve', question: 'Solve it', questionId: qid }),
    'attempt_first'
  );
  const guided = await context.buildAskPayload(student, { mode: 'teach', question: 'Teach me', questionId: qid });
  assert.equal(guided.revealAnswer, false);
  assert.equal(guided.context.question!.answer, null, 'no answer before an attempt');
  assert.equal(guided.context.question!.solution, null, 'no solution before an attempt');
  assert.deepEqual(guided.context.question!.options, ['1 s', '2 s', '3 s']);
  assert.deepEqual(await context.loadBankPreview(studentId, qid), {
    id: qid,
    text: 'A ball is thrown at 20 m/s at 30°. Find its time of flight.',
    subject: 'physics',
    chapter: 'Motion in a Plane',
    attempted: false,
  });

  await pool().query(
    `INSERT INTO ogcode_question_progress (user_id, question_id, total_attempts, attempted) VALUES ($1, $2, 1, false)`,
    [studentId, qid]
  );
  const solved = await context.buildAskPayload(student, {
    mode: 'solve',
    question: 'Solve it',
    questionId: qid,
    lang: 'hi-Latn',
    speech: false,
  });
  assert.equal(solved.revealAnswer, true);
  assert.equal(solved.context.question!.answer, '(B) 2 s');
  assert.match(solved.context.question!.solution!, /2 s/u);
  assert.equal(solved.lang, 'hi-Latn');
  assert.equal(solved.speech, false);
  await expectCode(
    context.buildAskPayload(student, { mode: 'solve', question: 'q', questionId: 'nope' }),
    'question_not_found'
  );
  env.TEACHER_LAUNCH_LESSON_ASK = '0';
  assert.equal(
    (await refused(await prepareExplain('ask', { mode: 'teach', question: 'q' }, { id: studentId, role: 'student' })))?.status,
    404
  );
  delete env.TEACHER_LAUNCH_LESSON_ASK;

  // ── Clean up: the bank rows, and both lessons rollbacks ──
  await pool().query(`DELETE FROM ogcode_question_progress WHERE question_id = $1`, [qid]);
  await pool().query(`DELETE FROM ogcode_questions WHERE id = $1`, [qid]);
  if (createdBank) {
    await pool().query(`DROP TABLE ogcode_question_progress`);
    await pool().query(`DROP TABLE ogcode_questions`);
  }
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261220_lessons_jobs.rollback.sql'), 'utf8'));
  await pool().query(readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8'));
  await pool().query(`DELETE FROM origin_users WHERE id = ANY($1)`, [[adminId, studentId]]);
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
});
