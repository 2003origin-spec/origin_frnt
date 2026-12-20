-- Rollback for 20261215_lessons_core.sql — removes the lesson explainer's tables (lessons, versions,
-- review comments, student progress and events). The narration files under lessons/ in the
-- private R2 bucket are NOT deleted by SQL: remove them by hand if the feature is dropped for good.
-- Audit events stay in app.audit_events.

-- Phase 3's job table (20261220_lessons_jobs.sql), when it was applied.
DROP TABLE IF EXISTS lessons.generation_jobs;

DROP TABLE IF EXISTS lessons.events;

DROP TABLE IF EXISTS lessons.progress;

DROP TABLE IF EXISTS lessons.reviews;

DROP TABLE IF EXISTS lessons.lesson_versions;

DROP TABLE IF EXISTS lessons.lessons;

DROP SCHEMA IF EXISTS lessons;

DELETE FROM app.migrations WHERE id = '20261215_lessons_core';
