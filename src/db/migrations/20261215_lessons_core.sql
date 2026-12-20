-- Lesson explainer (allmd/LESSON_EXPLAINER_PLAN.md §5): lessons, their versions (the Board
-- Script and its narration timings), teacher review comments, and each student's progress and
-- concept-check answers. USER database. Idempotent + additive.
-- Mirrored at runtime by ensureLessonsSchema() (src/server/lessons/schema.ts);
-- tests/lessons/lessons-schema.test.ts keeps the two identical.
-- NOT in the prebuild allowlist (scripts/run-migrations.mjs), same as Notes / Origin NOW / Study Music:
-- prod gets it the first time /admin/lessons or a lessons API is used, or run this file by hand on Neon.
-- Narration audio lives in the PRIVATE R2 bucket under lessons/; this file holds no audio.
-- The authoring job table (lessons.generation_jobs) arrives with the pipeline, in its own migration.

CREATE SCHEMA IF NOT EXISTS lessons;

CREATE TABLE IF NOT EXISTS lessons.lessons (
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
);

CREATE INDEX IF NOT EXISTS lessons_published_idx ON lessons.lessons (class_level, subject, syllabus_key, sort_order) WHERE status = 'published';

CREATE TABLE IF NOT EXISTS lessons.lesson_versions (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS lesson_versions_one_published_idx ON lessons.lesson_versions (lesson_id, lang) WHERE status = 'published';

CREATE TABLE IF NOT EXISTS lessons.reviews (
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
);

CREATE INDEX IF NOT EXISTS lesson_reviews_version_idx ON lessons.reviews (version_id, created_at);

CREATE TABLE IF NOT EXISTS lessons.progress (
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
);

CREATE TABLE IF NOT EXISTS lessons.events (
  id         UUID PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES origin_users(id) ON DELETE CASCADE,
  lesson_id  UUID NOT NULL REFERENCES lessons.lessons(id) ON DELETE CASCADE,
  version_id UUID REFERENCES lessons.lesson_versions(id) ON DELETE SET NULL,
  scene_id   TEXT,
  kind       TEXT NOT NULL CHECK (kind IN ('gate_answer','doubt','complete','feedback')),
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lesson_events_user_lesson_idx ON lessons.events (user_id, lesson_id, created_at);

CREATE INDEX IF NOT EXISTS lesson_events_version_scene_idx ON lessons.events (version_id, scene_id, kind);

CREATE TABLE IF NOT EXISTS app.migrations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO app.migrations (id, name)
VALUES ('20261215_lessons_core', 'lesson explainer — lessons.lessons, lesson_versions, reviews, progress, events')
ON CONFLICT (id) DO NOTHING;
