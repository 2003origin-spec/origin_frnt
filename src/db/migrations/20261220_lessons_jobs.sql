-- Lesson explainer, Phase 3 (allmd/LESSON_EXPLAINER_PLAN.md §5, §7 Phase 3): the authoring
-- pipeline's jobs. A job writes, checks and voices a lesson (generate), voices an existing script
-- (revoice) or makes a Hinglish version (variant). The worker (origin-ai lesson-worker) holds no
-- state: this row carries the job's input, its checkpoints (artifacts), its lease and its spend.
-- USER database. Idempotent + additive. Needs 20261215_lessons_core.sql first.
-- Mirrored at runtime by ensureLessonsSchema() (src/server/lessons/schema.ts);
-- tests/lessons/lessons-schema.test.ts keeps the two identical.
-- NOT in the prebuild allowlist, like 20261215_lessons_core.sql.

CREATE TABLE IF NOT EXISTS lessons.generation_jobs (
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
);

CREATE INDEX IF NOT EXISTS lesson_jobs_open_idx ON lessons.generation_jobs (status, lease_until) WHERE status IN ('queued','processing');

CREATE INDEX IF NOT EXISTS lesson_jobs_lesson_idx ON lessons.generation_jobs (lesson_id, created_at);

CREATE TABLE IF NOT EXISTS app.migrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO app.migrations (id, name)
VALUES ('20261220_lessons_jobs', 'lesson explainer — lessons.generation_jobs (authoring pipeline)')
ON CONFLICT (id) DO NOTHING;
