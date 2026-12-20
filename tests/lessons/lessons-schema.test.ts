/**
 * The runtime ensure (src/server/lessons/schema.ts) and the migration file must
 * stay identical, statement for statement — prod may get either one; the
 * rollback must drop everything the migration created. Read as text so this
 * stays a pure unit test. allmd/LESSON_EXPLAINER_PLAN.md §5, §13.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EXAM_TAGS, LESSON_LANGS, LESSON_SUBJECTS } from '../../src/lib/lesson/board-script';
import {
  LESSON_ACCESS,
  LESSON_COMMENT_MAX,
  LESSON_EVENT_KINDS,
  LESSON_MAX_POSITION_MS,
  LESSON_REVIEW_KINDS,
  LESSON_REVIEW_STATUSES,
  LESSON_SLUG_PATTERN,
  LESSON_STATUSES,
  LESSON_TITLE_MAX,
  LESSON_VERSION_STATUSES,
  lessonAudioPrefix,
} from '../../src/lib/lesson/lesson-api';

const root = process.cwd();
const ID = '20261215_lessons_core';
const runtime = readFileSync(join(root, 'src/server/lessons/schema.ts'), 'utf8');
const migration = readFileSync(join(root, `src/db/migrations/${ID}.sql`), 'utf8');
const rollback = readFileSync(join(root, `src/db/migrations/${ID}.rollback.sql`), 'utf8');
const runner = readFileSync(join(root, 'scripts/run-migrations.mjs'), 'utf8');

function runtimeStatements(): string[] {
  const start = runtime.indexOf('LESSONS_SCHEMA_DDL: readonly string[]');
  const block = runtime.slice(start, runtime.indexOf('\n];', start));
  return [...block.matchAll(/`([\s\S]*?)`/gu)].map((m) => m[1]);
}

/** The migration's statements, minus the shared app.migrations ledger lines. */
function migrationStatements(): string[] {
  return migration
    .replace(/^--.*$/gmu, '')
    .split(/;\s*\n/u)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes('app.migrations'));
}

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',');

test('runtime DDL equals the migration, statement for statement, in order', () => {
  const statements = runtimeStatements();
  assert.equal(statements.length, 11, `expected the full DDL list, got ${statements.length}`);
  assert.deepEqual(statements, migrationStatements());
});

test('the DDL is idempotent and additive', () => {
  for (const statement of runtimeStatements()) {
    assert.match(statement, /IF NOT EXISTS/u, statement.slice(0, 60));
    assert.doesNotMatch(
      statement.replace(/ON DELETE (CASCADE|SET NULL)/gu, ''),
      /\bDROP\b|\bALTER\b|\bDELETE\b/u
    );
  }
});

test('the table limits match the validation rules', () => {
  assert.match(
    migration,
    new RegExp(`char_length\\(title\\) BETWEEN 1 AND ${LESSON_TITLE_MAX}\\b`, 'u')
  );
  assert.match(
    migration,
    new RegExp(`char_length\\(comment\\) BETWEEN 1 AND ${LESSON_COMMENT_MAX}\\b`, 'u')
  );
  assert.ok(migration.includes(`slug ~ '${LESSON_SLUG_PATTERN.source}'`), 'slug pattern');
  assert.ok(migration.includes(`subject IN (${list(LESSON_SUBJECTS)})`));
  assert.ok(migration.includes(`access IN (${list(LESSON_ACCESS)})`));
  assert.ok(migration.includes(`status IN (${list(LESSON_STATUSES)})`));
  assert.ok(migration.includes(`status IN (${list(LESSON_VERSION_STATUSES)})`));
  assert.ok(migration.includes(`kind IN (${list(LESSON_EVENT_KINDS)})`));
  assert.ok(migration.includes(`kind IN (${list(LESSON_REVIEW_KINDS)})`));
  assert.ok(migration.includes(`status IN (${list(LESSON_REVIEW_STATUSES)})`));
  assert.equal(
    migration.split(`lang IN (${list(LESSON_LANGS)})`).length - 1,
    2,
    'lesson_versions.lang and progress.lang'
  );
  assert.equal(
    migration.split(`BETWEEN 0 AND ${LESSON_MAX_POSITION_MS}`).length - 1,
    3,
    'duration_ms, last_t_ms, furthest_ms'
  );
  assert.equal(EXAM_TAGS.length, 3);
});

test("a version's audio prefix is the shape the table checks", () => {
  const pattern = /audio_prefix ~ '([^']+)'/u.exec(migration)?.[1];
  assert.ok(pattern);
  for (const lang of LESSON_LANGS) {
    assert.match(
      lessonAudioPrefix('0b0e2c1e-1111-4111-8111-111111111111', 3, lang),
      new RegExp(pattern, 'u')
    );
  }
  assert.doesNotMatch('music/tracks/', new RegExp(pattern, 'u'));
});

test('only one published version per lesson and language can exist', () => {
  assert.match(
    migration,
    /CREATE UNIQUE INDEX IF NOT EXISTS lesson_versions_one_published_idx ON lessons\.lesson_versions \(lesson_id, lang\) WHERE status = 'published'/u
  );
});

test("user ids are TEXT with a foreign key to origin_users; a student's rows go with the student", () => {
  assert.equal(
    migration.split('user_id       TEXT NOT NULL REFERENCES origin_users(id) ON DELETE CASCADE')
      .length - 1,
    1,
    'progress'
  );
  assert.equal(
    migration.split('user_id    TEXT NOT NULL REFERENCES origin_users(id) ON DELETE CASCADE')
      .length - 1,
    1,
    'events'
  );
  assert.match(migration, /created_by\s+TEXT REFERENCES origin_users\(id\) ON DELETE SET NULL/u);
  assert.match(migration, /reviewer_id TEXT REFERENCES origin_users\(id\) ON DELETE SET NULL/u);
});

test("the migration records itself with the runtime's id and name", () => {
  // Quote style and line wrapping are the formatter's business, not this test's.
  assert.match(runtime, new RegExp(`LESSONS_MIGRATION_ID = ['"]${ID}['"]`, 'u'));
  const name = /LESSONS_MIGRATION_NAME =\s*['"]([^'"]+)['"]/u.exec(runtime)?.[1];
  assert.ok(name);
  assert.ok(migration.includes(`VALUES ('${ID}', '${name}')`));
});

test('the rollback drops everything the migration created, children first', () => {
  const created = [...migration.matchAll(/CREATE TABLE IF NOT EXISTS (lessons\.\w+)/gu)].map(
    (m) => m[1]
  );
  assert.deepEqual(created, [
    'lessons.lessons',
    'lessons.lesson_versions',
    'lessons.reviews',
    'lessons.progress',
    'lessons.events',
  ]);
  const dropped = [...rollback.matchAll(/DROP TABLE IF EXISTS (lessons\.\w+);/gu)].map((m) => m[1]);
  // The core rollback first drops Phase 3's job table (it depends on these tables), then its own.
  assert.deepEqual(dropped, ['lessons.generation_jobs', ...[...created].reverse()]);
  assert.match(rollback, /DROP SCHEMA IF EXISTS lessons;/u);
  assert.doesNotMatch(
    rollback,
    /CASCADE/u,
    'no CASCADE: never drop something the migration did not create'
  );
  assert.ok(rollback.includes(`DELETE FROM app.migrations WHERE id = '${ID}'`));
});

test('like Notes and Study Music, the migration is not in the prebuild allowlist', () => {
  assert.doesNotMatch(runner, /lessons_core/u);
});

test("account deletion removes a student's lesson rows", () => {
  const deletion = readFileSync(join(root, 'src/server/account-deletion.ts'), 'utf8');
  assert.match(deletion, /DELETE FROM lessons\.events WHERE user_id = \$1/u);
  assert.match(deletion, /DELETE FROM lessons\.progress WHERE user_id = \$1/u);
});

// ─── Phase 3: the job table ─────────────────────────────────────────────────

const JOBS_ID = '20261220_lessons_jobs';
const jobsMigration = readFileSync(join(root, `src/db/migrations/${JOBS_ID}.sql`), 'utf8');
const jobsRollback = readFileSync(join(root, `src/db/migrations/${JOBS_ID}.rollback.sql`), 'utf8');

function jobsRuntimeStatements(): string[] {
  const start = runtime.indexOf('LESSONS_JOBS_SCHEMA_DDL: readonly string[]');
  const block = runtime.slice(start, runtime.indexOf('\n];', start));
  return [...block.matchAll(/`([\s\S]*?)`/gu)].map((m) => m[1]);
}

test('the job table: runtime DDL equals its migration, and both are applied together', () => {
  const fromFile = jobsMigration
    .replace(/^--.*$/gmu, '')
    .split(/;\s*\n/u)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes('app.migrations'));
  assert.equal(jobsRuntimeStatements().length, 3);
  assert.deepEqual(jobsRuntimeStatements(), fromFile);
  for (const statement of jobsRuntimeStatements()) assert.match(statement, /IF NOT EXISTS/u);
  assert.match(runtime, /\[\.\.\.LESSONS_SCHEMA_DDL, \.\.\.LESSONS_JOBS_SCHEMA_DDL, \.\.\.LESSONS_JOB_STEPS_SCHEMA_DDL\]/u);
  assert.match(runtime, new RegExp(`LESSONS_JOBS_MIGRATION_ID = ['"]${JOBS_ID}['"]`, 'u'));
  assert.match(jobsRollback, /DROP TABLE IF EXISTS lessons\.generation_jobs;/u);
  assert.doesNotMatch(jobsRollback, /CASCADE|DROP SCHEMA/u, 'the job rollback leaves the lessons schema alone');
  assert.ok(jobsRollback.includes(`DELETE FROM app.migrations WHERE id = '${JOBS_ID}'`));
  assert.doesNotMatch(runner, /lessons_jobs/u);
});

test('the core rollback also drops the job table when it exists, children first', () => {
  const dropped = [...rollback.matchAll(/DROP TABLE IF EXISTS (lessons\.\w+);/gu)].map((m) => m[1]);
  assert.equal(dropped[0], 'lessons.generation_jobs');
});


// ─── A long job runs in parts: the steps counter ────────────────────────────

const STEPS_ID = '20261221_lessons_job_steps';
const stepsMigration = readFileSync(join(root, `src/db/migrations/${STEPS_ID}.sql`), 'utf8');
const stepsRollback = readFileSync(join(root, `src/db/migrations/${STEPS_ID}.rollback.sql`), 'utf8');

test('the steps counter: runtime DDL equals its migration, adds one column, and rolls back alone', () => {
  const start = runtime.indexOf('LESSONS_JOB_STEPS_SCHEMA_DDL: readonly string[]');
  const block = runtime.slice(start, runtime.indexOf('\n];', start));
  const statements = [...block.matchAll(/`([\s\S]*?)`/gu)].map((m) => m[1]);
  const fromFile = stepsMigration
    .replace(/^--.*$/gmu, '')
    .split(/;\s*\n/u)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes('app.migrations'));
  assert.equal(statements.length, 1);
  assert.deepEqual(statements, fromFile);
  // Additive and safe to run on every start: one new column, with a default, only if missing.
  assert.match(statements[0], /^ALTER TABLE lessons\.generation_jobs ADD COLUMN IF NOT EXISTS steps INTEGER NOT NULL DEFAULT 0 /u);
  assert.match(runtime, new RegExp(`LESSONS_JOB_STEPS_MIGRATION_ID = ['"]${STEPS_ID}['"]`, 'u'));
  const name = /LESSONS_JOB_STEPS_MIGRATION_NAME =\s*['"]([^'"]+)['"]/u.exec(runtime)?.[1];
  assert.ok(name);
  assert.ok(stepsMigration.includes(`VALUES ('${STEPS_ID}', '${name}')`));
  assert.match(stepsRollback, /ALTER TABLE IF EXISTS lessons\.generation_jobs DROP COLUMN IF EXISTS steps;/u);
  assert.doesNotMatch(stepsRollback, /DROP TABLE|DROP SCHEMA|CASCADE/u);
  assert.ok(stepsRollback.includes(`DELETE FROM app.migrations WHERE id = '${STEPS_ID}'`));
  assert.doesNotMatch(runner, /lessons_job_steps/u, 'not in the prebuild allowlist, like the other lessons migrations');
});
