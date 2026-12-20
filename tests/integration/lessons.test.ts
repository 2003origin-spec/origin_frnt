/**
 * The lesson explainer against a real Postgres (allmd/LESSON_EXPLAINER_PLAN.md
 * §13). Needs USER_DATABASE_URL (and OGCODE_DATABASE_URL, same DB) pointing at
 * a THROWAWAY database — it ends by running the rollback SQL, which drops the
 * `lessons` schema.
 *
 *   USER_DATABASE_URL=… OGCODE_DATABASE_URL=… AUTH_JWT_SECRET_CURRENT=… \
 *   npx tsx --test --test-concurrency=1 tests/integration/lessons.test.ts
 *
 * NOT under --conditions=react-server (the npm test:integration script): the
 * student handler imports src/server/incidents.ts (flag kill switch), which
 * imports next/navigation, and that client module can't load with React's
 * server build. Under that condition the test skips with this reason. Skipped
 * too when USER_DATABASE_URL is unset.
 *
 * Signing a narration link is pure arithmetic (no call to R2), so the R2
 * settings here are placeholders and nothing is uploaded.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextRequest } from 'next/server';

import type { LessonManifest, LessonSummary } from '@/lib/lesson/lesson-api';
import { ACCESS_FINGERPRINT_HEADER, issueAccessTokenForUser } from '@/server/auth-jwt';
import { ensureUserSchema } from '@/server/db-users';
import { ensureLessonsSchema } from '@/server/lessons/schema';
import { LessonError } from '@/server/lessons/store';
import type { StoredUser } from '@/server/store';
import { getUserPostgresPool } from '@/server/user-postgres';

import { dbConfigured, makeId } from './_db';

const root = process.cwd();
const skip = dbConfigured() ? false : 'USER_DATABASE_URL not set';

// Loaded in the test (see the header): these pull in src/server/incidents.ts.
let admin: typeof import('@/server/lessons/admin');
let handleLessonsApi: typeof import('@/server/lessons/student-api').handleLessonsApi;

const adminId = makeId('user_lesson_admin');
const studentId = makeId('user_lesson_student');
const otherId = makeId('user_lesson_other');

const fixture = (): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      join(root, 'src/lib/lesson/schema/fixtures/projectile-two-motions.en.json'),
      'utf8'
    )
  ) as Record<string, unknown>;
// A slug of its own, so a run never collides with a lesson left behind by another.
const slug = `it-${randomUUID().slice(0, 8)}`;
const script = () => ({ ...fixture(), lesson_id: slug });

function pool() {
  const p = getUserPostgresPool();
  if (!p) throw new Error('no pool');
  return p;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<LessonError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof LessonError, `expected LessonError ${code}, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${code}`);
}

async function bearer(id: string, role: StoredUser['role']) {
  const issued = await issueAccessTokenForUser(
    { id, role, authTokenVersion: 0 } as StoredUser,
    randomUUID()
  );
  return {
    authorization: `Bearer ${issued.accessToken}`,
    [ACCESS_FINGERPRINT_HEADER]: issued.accessFingerprint,
  };
}

let studentAuth: Record<string, string> = {};
let otherAuth: Record<string, string> = {};
let adminAuth: Record<string, string> = {};

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers = studentAuth
): Promise<Response> {
  const [pathname, query = ''] = path.split('?');
  const request = new NextRequest(
    new URL(`/api/lessons/${pathname}${query ? `?${query}` : ''}`, 'https://www.o3origin.com'),
    {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
  );
  const res = await handleLessonsApi(method, request, pathname.split('/').filter(Boolean), 'web');
  assert.ok(res, `${method} ${path} matched no route`);
  return res;
}
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

test('lessons end to end on a throwaway DB', { skip }, async (t) => {
  try {
    admin = await import('@/server/lessons/admin');
    ({ handleLessonsApi } = await import('@/server/lessons/student-api'));
  } catch (error) {
    t.skip(
      `run without --conditions=react-server (${error instanceof Error ? error.message.slice(0, 80) : 'import failed'})`
    );
    return;
  }
  const env = process.env as Record<string, string | undefined>;
  env.AUTH_JWT_SECRET_CURRENT ??= 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY';
  env.R2_ENDPOINT ??= 'http://127.0.0.1:9466';
  env.R2_ACCESS_KEY_ID ??= 'dev';
  env.R2_SECRET_ACCESS_KEY ??= 'dev-secret';
  env.R2_BUCKET_NAME ??= 'public-dev';
  env.R2_PRIVATE_BUCKET ??= 'private-dev';
  delete env.TEACHER_LAUNCH_LESSONS; // dev default: on
  env.TEACHER_LAUNCH_PREMIUM_SUBSCRIPTIONS = '0'; // premium gating off until the premium step below

  // Schema: twice, idempotent.
  await ensureUserSchema();
  await ensureLessonsSchema();
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
  await ensureLessonsSchema();
  const ledger = await pool().query(
    `SELECT 1 FROM app.migrations WHERE id = '20261215_lessons_core'`
  );
  assert.equal(ledger.rowCount, 1);

  for (const [id, role] of [
    [adminId, 'admin'],
    [studentId, 'student'],
    [otherId, 'student'],
  ] as const) {
    await pool().query(
      `INSERT INTO origin_users (id, name, email, role, password_hash) VALUES ($1, $2, $3, $4, 'x') ON CONFLICT (id) DO NOTHING`,
      [id, id, `${id}@example.test`, role]
    );
  }
  studentAuth = await bearer(studentId, 'student');
  otherAuth = await bearer(otherId, 'student');
  adminAuth = await bearer(adminId, 'admin');

  // ── Import: a broken script is refused with its problems and stores nothing ──
  const broken = script() as unknown as { scenes: Array<{ beats: Array<{ ops: unknown[] }> }> };
  broken.scenes[1].beats[0].ops.push({
    op: 'highlight',
    at: 'start',
    target: 'nothing_here',
    style: 'circle',
  });
  const refusal = await expectCode(
    admin.importLesson(adminId, { script: broken }),
    'invalid_script'
  );
  assert.equal(refusal.status, 422);
  assert.ok(Array.isArray(refusal.extra?.issues) && (refusal.extra.issues as unknown[]).length > 0);
  await expectCode(
    admin.importLesson(adminId, { script: script(), timings: { nope: {} } }),
    'invalid_timings'
  );
  await expectCode(
    admin.importLesson(adminId, {
      script: script(),
      timings: { s1: { s1b1: { durationMs: 1000, marks: { m1: 5000 } } } },
    }),
    'invalid_timings'
  );
  await expectCode(
    admin.importLesson(adminId, { script: script(), access: 'vip' }),
    'invalid_access'
  );
  assert.equal(
    (await pool().query(`SELECT 1 FROM lessons.lessons WHERE slug = $1`, [slug])).rowCount,
    0
  );

  // ── Import: a good script becomes version 1, in review ──
  const first = await admin.importLesson(adminId, {
    script: script(),
    timings: { s1: { s1b1: { durationMs: 9000, marks: { m1: 5200 } } } },
  });
  assert.equal(first.created, true);
  assert.equal(first.version.version, 1);
  assert.equal(first.version.status, 'review');
  assert.deepEqual(first.warnings, []);
  assert.ok(first.version.durationMs > 300_000, 'about seven minutes');
  const lessonId = first.lesson.id;
  const v1 = first.version.id;

  // Nothing is published yet: a student sees nothing, by list or by link.
  assert.deepEqual(
    (await json<{ lessons: LessonSummary[] }>(await call('GET', ''))).lessons.filter(
      (l) => l.slug === slug
    ),
    []
  );
  assert.equal((await call('GET', slug)).status, 404);
  assert.equal((await call('GET', lessonId)).status, 404);

  // ── Review: an open flag blocks approval; publish needs approval first ──
  const detail = await admin.getVersionForAdmin(v1);
  assert.equal(detail.manifest.script.lesson_id, slug);
  assert.equal(detail.manifest.timings.s1.s1b1.durationMs, 9000);
  await expectCode(admin.publishApprovedVersion(adminId, v1), 'wrong_status');
  await expectCode(
    admin.addComment(adminId, v1, { comment: 'x', beatId: 'no_such_beat' }),
    'invalid_comment'
  );
  await expectCode(admin.addComment(adminId, v1, { comment: '   ' }), 'invalid_comment');
  const flag = await admin.addComment(adminId, v1, {
    kind: 'flag',
    comment: 'Check the value of g here.',
    sceneId: 's3',
    beatId: 's3b3',
  });
  assert.equal(flag.kind, 'flag');
  await expectCode(admin.approveVersion(adminId, v1), 'open_flags');
  await admin.resolveComment(adminId, flag.id);
  await expectCode(admin.resolveComment(adminId, flag.id), 'not_found');
  assert.equal((await admin.approveVersion(adminId, v1)).status, 'approved');
  await expectCode(admin.approveVersion(adminId, v1), 'wrong_status');
  const published = await admin.publishApprovedVersion(adminId, v1);
  assert.equal(published.version.status, 'published');
  assert.equal(published.lesson.status, 'published');

  // Every admin write left an audit row.
  const audits = await pool().query<{ action: string }>(
    `SELECT action FROM app.audit_events WHERE actor_user_id = $1 AND action LIKE 'lesson.%' ORDER BY action`,
    [adminId]
  );
  assert.deepEqual(
    [...new Set(audits.rows.map((r) => r.action))],
    [
      'lesson.review.added',
      'lesson.review.resolved',
      'lesson.version.approved',
      'lesson.version.imported',
      'lesson.version.published',
    ]
  );

  // ── Student: the catalog and the manifest ──
  const listed = (
    await json<{ lessons: LessonSummary[] }>(await call('GET', '?class=11&subject=physics'))
  ).lessons.find((l) => l.slug === slug);
  assert.ok(listed, 'the lesson is in the catalog');
  assert.equal(listed.chapterName, 'Motion in a Plane');
  assert.equal(listed.locked, false);
  assert.equal(listed.progress, null);
  assert.deepEqual(listed.langs, ['en-IN']);
  assert.equal(
    (await json<{ lessons: LessonSummary[] }>(await call('GET', '?class=12'))).lessons.some(
      (l) => l.slug === slug
    ),
    false
  );

  const opened = await call('GET', slug);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get('cache-control'), 'private, no-store');
  const manifest = await json<LessonManifest>(opened);
  assert.equal(manifest.version.id, v1);
  assert.equal(manifest.script.scenes.length, 7);
  assert.deepEqual(manifest.audio, {});
  assert.equal(manifest.audioExpiresAt, null);
  assert.equal(manifest.progress, null);
  assert.equal(
    (await json<LessonManifest>(await call('GET', lessonId))).lesson.slug,
    slug,
    'by id too'
  );
  assert.equal(
    (await json<LessonManifest>(await call('GET', `${slug}?lang=hi-Latn`))).version.lang,
    'en-IN',
    'falls back to English'
  );

  // ── Progress: furthest only grows, completion sticks, each student has their own ──
  const at = (tMs: number, furthestMs: number, completed = false) => ({
    versionId: v1,
    lang: 'en-IN',
    sceneId: 's2',
    tMs,
    furthestMs,
    completed,
  });
  assert.equal((await call('PUT', `${lessonId}/progress`, at(5000, 85_000))).status, 200);
  const back = await json<{ progress: { tMs: number; furthestMs: number; completed: boolean } }>(
    await call('PUT', `${lessonId}/progress`, at(1000, 20_000))
  );
  assert.deepEqual(back.progress, {
    lang: 'en-IN',
    sceneId: 's2',
    tMs: 1000,
    furthestMs: 85_000,
    completed: false,
  });
  await call('PUT', `${lessonId}/progress`, at(2000, 400_000, true));
  const replay = await json<{ progress: { completed: boolean; furthestMs: number } }>(
    await call('PUT', `${lessonId}/progress`, at(0, 0))
  );
  assert.equal(replay.progress.completed, true, 'a replay does not undo completion');
  assert.equal(replay.progress.furthestMs, 400_000);
  assert.equal((await json<LessonManifest>(await call('GET', slug))).progress?.completed, true);
  assert.equal(
    (await json<LessonManifest>(await call('GET', slug, undefined, otherAuth))).progress,
    null,
    "another student's progress is their own"
  );

  assert.equal((await call('PUT', `${lessonId}/progress`, { ...at(1, 1), tMs: -5 })).status, 400);
  const stranger = await call('PUT', `${lessonId}/progress`, {
    ...at(1, 1),
    versionId: randomUUID(),
  });
  assert.equal((await json<{ code: string }>(stranger)).code, 'invalid_version');
  assert.equal((await call('PUT', `${randomUUID()}/progress`, at(1, 1))).status, 404);

  // ── Events: stored once, however often they are sent ──
  const events = [
    {
      id: randomUUID(),
      kind: 'gate_answer',
      sceneId: 's2',
      payload: { correct: false, attempts: 2 },
    },
    { id: randomUUID(), kind: 'complete', payload: { right: 2, total: 3 } },
  ];
  assert.deepEqual(
    await json(await call('POST', `${lessonId}/events`, { versionId: v1, events })),
    { stored: 2 }
  );
  assert.deepEqual(
    await json(await call('POST', `${lessonId}/events`, { versionId: v1, events })),
    { stored: 0 }
  );
  assert.equal(
    (
      await call('POST', `${lessonId}/events`, {
        versionId: v1,
        events: [{ id: randomUUID(), kind: 'doubt', payload: {} }],
      })
    ).status,
    400
  );
  // Another student re-using an event id cannot overwrite or read the first one.
  assert.deepEqual(
    await json(await call('POST', `${lessonId}/events`, { versionId: v1, events }, otherAuth)),
    { stored: 0 }
  );
  const mine = await pool().query(`SELECT user_id FROM lessons.events WHERE id = $1`, [
    events[0].id,
  ]);
  assert.equal(mine.rows[0].user_id, studentId);

  // Practice picks never fail the page: with no question bank here, the list is empty.
  const picks = await call('GET', `${lessonId}/practice`);
  assert.equal(picks.status, 200);
  assert.ok(Array.isArray((await json<{ picks: unknown[] }>(picks)).picks));

  // ── Narration links: only keys under the version's own prefix are signed ──
  const prefix = `lessons/${lessonId}/v1/en-IN/audio/`;
  await pool().query(`UPDATE lessons.lesson_versions SET audio = $2::jsonb WHERE id = $1`, [
    v1,
    JSON.stringify({
      s1: { key: `${prefix}s1.m4a` },
      s2: { key: 'music/tracks/someone-elses.m4a' },
      s3: { key: `${prefix}s4.m4a` },
    }),
  ]);
  const voiced = await json<LessonManifest>(await call('GET', slug));
  assert.deepEqual(
    Object.keys(voiced.audio),
    ['s1'],
    'a key outside the prefix, or for another scene, is never signed'
  );
  assert.match(
    voiced.audio.s1,
    /private-dev\/lessons\/[0-9a-f-]{36}\/v1\/en-IN\/audio\/s1\.m4a\?.*X-Amz-Signature=/u
  );
  assert.ok(
    voiced.audioExpiresAt && new Date(voiced.audioExpiresAt).getTime() > Date.now() + 50 * 60 * 1000
  );

  // ── A second import is version 2; publishing it replaces version 1 ──
  const second = await admin.importLesson(adminId, {
    script: { ...script(), title: 'Projectile motion, revised' },
  });
  assert.equal(second.created, false);
  assert.equal(second.version.version, 2);
  assert.equal(
    (await json<LessonManifest>(await call('GET', slug))).version.id,
    v1,
    'students keep version 1 until version 2 is published'
  );
  await admin.approveVersion(adminId, second.version.id);
  const replaced = await admin.publishApprovedVersion(adminId, second.version.id);
  assert.equal(replaced.lesson.title, 'Projectile motion, revised');
  const states = await pool().query<{ version: number; status: string }>(
    `SELECT version, status FROM lessons.lesson_versions WHERE lesson_id = $1 ORDER BY version`,
    [lessonId]
  );
  assert.deepEqual(states.rows, [
    { version: 1, status: 'superseded' },
    { version: 2, status: 'published' },
  ]);
  assert.equal((await json<LessonManifest>(await call('GET', slug))).version.version, 2);
  // The table itself refuses a second published version.
  await assert.rejects(
    pool().query(`UPDATE lessons.lesson_versions SET status = 'published' WHERE id = $1`, [v1]),
    /lesson_versions_one_published_idx/u
  );
  // A rejected version cannot be published.
  const third = await admin.importLesson(adminId, { script: script() });
  assert.equal((await admin.rejectVersion(adminId, third.version.id)).status, 'rejected');
  await expectCode(admin.approveVersion(adminId, third.version.id), 'wrong_status');

  // ── Premium: a locked lesson is listed as locked and cannot be opened ──
  await admin.updateLesson(adminId, lessonId, { access: 'premium', sortOrder: 3 });
  await expectCode(admin.updateLesson(adminId, lessonId, { access: 'gold' }), 'invalid_lesson');
  assert.equal((await call('GET', slug)).status, 200, 'premium gating is off: everyone may watch');
  env.TEACHER_LAUNCH_PREMIUM_SUBSCRIPTIONS = '1';
  try {
    const locked = (await json<{ lessons: LessonSummary[] }>(await call('GET', ''))).lessons.find(
      (l) => l.slug === slug
    );
    assert.equal(locked?.locked, true);
    const refused = await call('GET', slug);
    assert.equal(refused.status, 403);
    assert.equal((await json<{ code: string }>(refused)).code, 'premium_required');
    assert.equal(
      (await call('PUT', `${lessonId}/progress`, { ...at(1, 1), versionId: second.version.id }))
        .status,
      403,
      'no writes to a lesson you cannot open'
    );
  } finally {
    env.TEACHER_LAUNCH_PREMIUM_SUBSCRIPTIONS = '0';
  }
  await admin.updateLesson(adminId, lessonId, { access: 'free' });

  // ── Roles and the flag ──
  assert.equal(
    (await call('GET', '', undefined, adminAuth)).status,
    403,
    'admins preview in /admin/lessons'
  );
  assert.equal((await call('GET', '', undefined, {})).status, 401);
  env.TEACHER_LAUNCH_LESSONS = '0';
  try {
    const off = await call('GET', slug);
    assert.equal(off.status, 404);
    assert.equal((await json<{ code: string }>(off)).code, 'feature_disabled');
  } finally {
    delete env.TEACHER_LAUNCH_LESSONS;
  }

  // ── Retire and restore ──
  assert.equal((await admin.retireLesson(adminId, lessonId)).status, 'retired');
  await expectCode(admin.retireLesson(adminId, lessonId), 'wrong_status');
  assert.equal((await call('GET', slug)).status, 404);
  assert.equal(
    (await json<{ lessons: LessonSummary[] }>(await call('GET', ''))).lessons.some(
      (l) => l.slug === slug
    ),
    false
  );
  assert.equal((await admin.restoreLesson(adminId, lessonId)).status, 'published');
  assert.equal((await call('GET', slug)).status, 200);
  const everything = await admin.listLessonsForAdmin();
  assert.equal(everything.lessons.find((l) => l.id === lessonId)?.versions.length, 3);

  // ── Deleting the lesson takes its versions, notes, progress and events with it ──
  await pool().query(`DELETE FROM lessons.lessons WHERE id = $1`, [lessonId]);
  for (const table of ['lesson_versions', 'reviews', 'progress', 'events']) {
    const column = table === 'reviews' ? 'version_id' : 'lesson_id';
    const left = await pool().query(`SELECT 1 FROM lessons.${table} WHERE ${column} = $1`, [
      table === 'reviews' ? v1 : lessonId,
    ]);
    assert.equal(left.rowCount, 0, table);
  }

  // The rollback drops exactly what the migration made.
  await pool().query(`DELETE FROM origin_users WHERE id = ANY($1)`, [
    [adminId, studentId, otherId],
  ]);
  await pool().query(
    readFileSync(join(root, 'src/db/migrations/20261215_lessons_core.rollback.sql'), 'utf8')
  );
  const gone = await pool().query(
    `SELECT 1 FROM information_schema.schemata WHERE schema_name = 'lessons'`
  );
  assert.equal(gone.rowCount, 0);
  globalThis.__originLessonsSchemaEnsured = false;
  globalThis.__originLessonsSchemaPromise = undefined;
});
