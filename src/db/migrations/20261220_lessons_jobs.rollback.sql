-- Rollback for 20261220_lessons_jobs.sql — removes the authoring pipeline's job table. Lessons and their
-- versions stay. Narration files under lessons/ in the private R2 bucket are not touched.

DROP TABLE IF EXISTS lessons.generation_jobs;

DELETE FROM app.migrations WHERE id = '20261220_lessons_jobs';
