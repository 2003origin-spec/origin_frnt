-- Rollback for 20261221_lessons_job_steps.sql — removes the parts counter. Jobs and their checkpoints stay.

ALTER TABLE IF EXISTS lessons.generation_jobs DROP COLUMN IF EXISTS steps;

DELETE FROM app.migrations WHERE id = '20261221_lessons_job_steps';
