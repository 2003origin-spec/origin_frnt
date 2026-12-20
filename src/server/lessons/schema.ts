/**
 * Lesson explainer — runtime schema ensure for the `lessons` schema (USER database).
 *
 * Mirrors src/db/migrations/20261215_lessons_core.sql, 20261220_lessons_jobs.sql
 * and 20261221_lessons_job_steps.sql statement for statement;
 * tests/lessons/lessons-schema.test.ts pins them together. Like Notes,
 * Origin NOW and Study Music, the migration is NOT in the prebuild allowlist
 * (scripts/run-migrations.mjs): prod gets the schema the first time
 * /admin/lessons or a lessons API is used, or by running the SQL by hand on
 * Neon. Plan: allmd/LESSON_EXPLAINER_PLAN.md §5.
 *
 * user_id / created_by are TEXT with a foreign key to origin_users(id), the
 * same type and pattern as music.listen_sessions. Accounts are anonymised, not
 * deleted, so src/server/account-deletion.ts removes a student's progress and
 * events itself; the CASCADE only matters for a hard delete.
 */

import { ensureUserSchema } from '@/server/db-users';
import { SCHEMA_DDL_LOCK_ID } from '@/server/schema-lock';
import { getUserPostgresPool, isUserPostgresConfigured } from '@/server/user-postgres';

declare global {
  var __originLessonsSchemaEnsured: boolean | undefined;
  var __originLessonsSchemaPromise: Promise<void> | undefined;
}

export const LESSONS_MIGRATION_ID = '20261215_lessons_core';
export const LESSONS_MIGRATION_NAME =
  'lesson explainer — lessons.lessons, lesson_versions, reviews, progress, events';

export const LESSONS_SCHEMA_DDL: readonly string[] = [
  `CREATE SCHEMA IF NOT EXISTS lessons`,
  `CREATE TABLE IF NOT EXISTS lessons.lessons (
  id            UUID PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title         TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  class_level   INTEGER NOT NULL CHECK (class_level BETWEEN 9 AND 12),
  subject       TEXT NOT NULL CHECK (subject IN ('physics','chemistry','mathematics','biology')),
  syllabus_key  TEXT NOT NULL CHECK (char_length(syllabus_key) BETWEEN 1 AND 120),
  bank_chapters TEXT[] NOT NULL DEFAULT '{}',
  concepts      TEXT[] NOT NULL DEFAULT '{}',
  exam_tags     TEXT[] NOT NULL DEFAULT '{}',
  access        TEXT NOT NULL DEFAULT 'free' CHECK (access IN ('free','premium')),
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','retired')),
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT REFERENCES origin_users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ
)`,
  `CREATE INDEX IF NOT EXISTS lessons_published_idx ON lessons.lessons (class_level, subject, syllabus_key, sort_order) WHERE status = 'published'`,
  `CREATE TABLE IF NOT EXISTS lessons.lesson_versions (
  id              UUID PRIMARY KEY,
  lesson_id       UUID NOT NULL REFERENCES lessons.lessons(id) ON DELETE CASCADE,
  lang            TEXT NOT NULL CHECK (lang IN ('en-IN','hi-Latn')),
  version         INTEGER NOT NULL CHECK (version >= 1),
  base_version_id UUID REFERENCES lessons.lesson_versions(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('draft','review','approved','published','superseded','rejected')),
  plan            JSONB,
  board_script    JSONB NOT NULL,
  timings         JSONB NOT NULL DEFAULT '{}'::jsonb,
  validation      JSONB NOT NULL DEFAULT '[]'::jsonb,
  audio           JSONB NOT NULL DEFAULT '{}'::jsonb,
  audio_prefix    TEXT NOT NULL CHECK (audio_prefix ~ '^lessons/[0-9a-f-]{36}/v[0-9]+/[A-Za-z-]+/audio/$'),
  duration_ms     INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 3600000),
  model_info      JSONB,
  created_by      TEXT REFERENCES origin_users(id) ON DELETE SET NULL,
  approved_by     TEXT REFERENCES origin_users(id) ON DELETE SET NULL,
  approved_at     TIMESTAMPTZ,
  published_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (lesson_id, lang, version)
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS lesson_versions_one_published_idx ON lessons.lesson_versions (lesson_id, lang) WHERE status = 'published'`,
  `CREATE TABLE IF NOT EXISTS lessons.reviews (
  id          UUID PRIMARY KEY,
  version_id  UUID NOT NULL REFERENCES lessons.lesson_versions(id) ON DELETE CASCADE,
  scene_id    TEXT,
  beat_id     TEXT,
  reviewer_id TEXT REFERENCES origin_users(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL DEFAULT 'comment' CHECK (kind IN ('comment','flag','edit','regen')),
  comment     TEXT NOT NULL CHECK (char_length(comment) BETWEEN 1 AND 2000),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
)`,
  `CREATE INDEX IF NOT EXISTS lesson_reviews_version_idx ON lessons.reviews (version_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS lessons.progress (
  user_id       TEXT NOT NULL REFERENCES origin_users(id) ON DELETE CASCADE,
  lesson_id     UUID NOT NULL REFERENCES lessons.lessons(id) ON DELETE CASCADE,
  version_id    UUID REFERENCES lessons.lesson_versions(id) ON DELETE SET NULL,
  lang          TEXT NOT NULL CHECK (lang IN ('en-IN','hi-Latn')),
  last_scene_id TEXT,
  last_t_ms     INTEGER NOT NULL DEFAULT 0 CHECK (last_t_ms BETWEEN 0 AND 3600000),
  furthest_ms   INTEGER NOT NULL DEFAULT 0 CHECK (furthest_ms BETWEEN 0 AND 3600000),
  completed_at  TIMESTAMPTZ,
  bookmarks     JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lesson_id)
)`,
  `CREATE TABLE IF NOT EXISTS lessons.events (
  id         UUID PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES origin_users(id) ON DELETE CASCADE,
  lesson_id  UUID NOT NULL REFERENCES lessons.lessons(id) ON DELETE CASCADE,
  version_id UUID REFERENCES lessons.lesson_versions(id) ON DELETE SET NULL,
  scene_id   TEXT,
  kind       TEXT NOT NULL CHECK (kind IN ('gate_answer','doubt','complete','feedback')),
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS lesson_events_user_lesson_idx ON lessons.events (user_id, lesson_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS lesson_events_version_scene_idx ON lessons.events (version_id, scene_id, kind)`,
];

export const LESSONS_JOBS_MIGRATION_ID = '20261220_lessons_jobs';
export const LESSONS_JOBS_MIGRATION_NAME =
  'lesson explainer — lessons.generation_jobs (authoring pipeline)';

/** Phase 3: the authoring pipeline's jobs (src/db/migrations/20261220_lessons_jobs.sql). */
export const LESSONS_JOBS_SCHEMA_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS lessons.generation_jobs (
  id                UUID PRIMARY KEY,
  lesson_id         UUID NOT NULL REFERENCES lessons.lessons(id) ON DELETE CASCADE,
  version_id        UUID REFERENCES lessons.lesson_versions(id) ON DELETE SET NULL,
  source_version_id UUID REFERENCES lessons.lesson_versions(id) ON DELETE SET NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('generate','revoice','variant')),
  lang              TEXT NOT NULL CHECK (lang IN ('en-IN','hi-Latn')),
  status            TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','succeeded','failed','cancelled')),
  stage             TEXT NOT NULL DEFAULT 'queued' CHECK (char_length(stage) BETWEEN 1 AND 40),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  run_id            UUID,
  lease_until       TIMESTAMPTZ,
  input             JSONB NOT NULL DEFAULT '{}'::jsonb,
  artifacts         JSONB NOT NULL DEFAULT '{}'::jsonb,
  cost              JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code        TEXT CHECK (error_code IS NULL OR char_length(error_code) <= 60),
  error_detail      TEXT CHECK (error_detail IS NULL OR char_length(error_detail) <= 2000),
  created_by        TEXT REFERENCES origin_users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at        TIMESTAMPTZ,
  finished_at       TIMESTAMPTZ
)`,
  `CREATE INDEX IF NOT EXISTS lesson_jobs_open_idx ON lessons.generation_jobs (status, lease_until) WHERE status IN ('queued','processing')`,
  `CREATE INDEX IF NOT EXISTS lesson_jobs_lesson_idx ON lessons.generation_jobs (lesson_id, created_at)`,
];

export const LESSONS_JOB_STEPS_MIGRATION_ID = '20261221_lessons_job_steps';
export const LESSONS_JOB_STEPS_MIGRATION_NAME =
  'lesson explainer — generation_jobs.steps (a long job runs in parts)';

/** A long job runs in parts (src/db/migrations/20261221_lessons_job_steps.sql). */
export const LESSONS_JOB_STEPS_SCHEMA_DDL: readonly string[] = [
  `ALTER TABLE lessons.generation_jobs ADD COLUMN IF NOT EXISTS steps INTEGER NOT NULL DEFAULT 0 CHECK (steps BETWEEN 0 AND 1000)`,
];

function pool() {
  const p = getUserPostgresPool();
  if (!p) throw new Error('USER_DATABASE_URL is not configured');
  return p;
}

export async function ensureLessonsSchema(): Promise<void> {
  if (!isUserPostgresConfigured()) return;
  if (globalThis.__originLessonsSchemaEnsured) return;
  if (!globalThis.__originLessonsSchemaPromise) {
    globalThis.__originLessonsSchemaPromise = (async () => {
      // origin_users must exist before the user_id / created_by FKs can validate.
      await ensureUserSchema();
      const client = await pool().connect();
      try {
        await client.query('BEGIN');
        // One shared lock for all runtime DDL (see src/server/schema-lock.ts).
        await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_DDL_LOCK_ID]);
        for (const statement of [...LESSONS_SCHEMA_DDL, ...LESSONS_JOBS_SCHEMA_DDL, ...LESSONS_JOB_STEPS_SCHEMA_DDL]) {
          await client.query(statement);
        }
        // ensureUserSchema() creates `app` but not the ledger table on a fresh DB.
        await client.query(`
          CREATE TABLE IF NOT EXISTS app.migrations (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);
        await client.query(
          'INSERT INTO app.migrations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
          [LESSONS_MIGRATION_ID, LESSONS_MIGRATION_NAME]
        );
        await client.query(
          'INSERT INTO app.migrations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
          [LESSONS_JOBS_MIGRATION_ID, LESSONS_JOBS_MIGRATION_NAME]
        );
        await client.query(
          'INSERT INTO app.migrations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
          [LESSONS_JOB_STEPS_MIGRATION_ID, LESSONS_JOB_STEPS_MIGRATION_NAME]
        );
        await client.query('COMMIT');
        globalThis.__originLessonsSchemaEnsured = true;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })().catch((error) => {
      globalThis.__originLessonsSchemaPromise = undefined;
      throw error;
    });
  }
  await globalThis.__originLessonsSchemaPromise;
}
