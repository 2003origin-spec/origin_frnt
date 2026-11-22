-- Rollback for 20261122_cbt_room_code_keep.sql. Drops only the kept-code
-- columns; every room's code (code_hash) keeps working.
-- Manual-only; the migration runner never executes rollback files.

ALTER TABLE cbt.rooms DROP COLUMN IF EXISTS code_kept_until;
ALTER TABLE cbt.rooms DROP COLUMN IF EXISTS code_kept;
