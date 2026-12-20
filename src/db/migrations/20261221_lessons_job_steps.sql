-- Lesson explainer (allmd/LESSON_EXPLAINER_PLAN.md §17): a long authoring job runs in parts.
-- `steps` counts the runs a job has had, so a job that keeps handing itself on without
-- finishing can be stopped. USER database. Idempotent + additive. Needs 20261220_lessons_jobs.sql first.
-- Mirrored at runtime by ensureLessonsSchema() (src/server/lessons/schema.ts);
-- tests/lessons/lessons-schema.test.ts keeps the two identical.
-- NOT in the prebuild allowlist, like the other lessons migrations.

ALTER TABLE lessons.generation_jobs ADD COLUMN IF NOT EXISTS steps INTEGER NOT NULL DEFAULT 0 CHECK (steps BETWEEN 0 AND 1000);

CREATE TABLE IF NOT EXISTS app.migrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO app.migrations (id, name)
VALUES ('20261221_lessons_job_steps', 'lesson explainer — generation_jobs.steps (a long job runs in parts)')
ON CONFLICT (id) DO NOTHING;
