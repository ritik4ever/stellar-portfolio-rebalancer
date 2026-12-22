-- Migration: 016_refresh_rotation_recovery (down)
-- Description: Rollback for recoverable refresh-token rotation state.
-- Rollback for: 016_refresh_rotation_recovery.up.sql

DROP INDEX IF EXISTS idx_refresh_token_rotations_status;

ALTER TABLE refresh_token_rotations DROP COLUMN IF EXISTS successor_generation;
ALTER TABLE refresh_token_rotations DROP COLUMN IF EXISTS successor_jti;
ALTER TABLE refresh_token_rotations DROP COLUMN IF EXISTS completed_at;
ALTER TABLE refresh_token_rotations DROP COLUMN IF EXISTS claimed_at;
ALTER TABLE refresh_token_rotations DROP COLUMN IF EXISTS attempt_count;
ALTER TABLE refresh_token_rotations DROP COLUMN IF EXISTS status;
