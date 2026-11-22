-- "Keep this code" for CBT room join codes (22/11/2026).
--
-- A room code is stored only as code_hash, so a teacher who left the room page
-- could only see a code again by rotating it, which broke the code students were
-- still typing. While kept, the console reads the SAME code back:
--   code_kept        the code, AES-256-GCM encrypted (src/server/cbt/room-code-pin.ts)
--   code_kept_until  when the keep runs out; closing the room clears both.
--
-- Additive and idempotent; mirrored by the runtime ensure in
-- src/server/cbt/cbt-schema.ts (applies itself on first use).

ALTER TABLE cbt.rooms ADD COLUMN IF NOT EXISTS code_kept TEXT;
ALTER TABLE cbt.rooms ADD COLUMN IF NOT EXISTS code_kept_until TIMESTAMPTZ;
