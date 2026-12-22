-- Migration: 016_refresh_rotation_recovery (up)
-- Description: Make refresh-token rotation recoverable (SPR-2026-377). A rotation is
--              now claimed atomically before the next generation is issued, so a
--              request that dies mid-rotation leaves an in_progress record instead of
--              an unconditional replay. A stale claim may be taken over a bounded
--              number of times, and callers can tell "not rotated yet" (in_progress)
--              apart from "already rotated" (completed).

ALTER TABLE refresh_token_rotations ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'completed';
ALTER TABLE refresh_token_rotations ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE refresh_token_rotations ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ NULL;
ALTER TABLE refresh_token_rotations ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL;
ALTER TABLE refresh_token_rotations ADD COLUMN IF NOT EXISTS successor_jti VARCHAR(64) NULL;
ALTER TABLE refresh_token_rotations ADD COLUMN IF NOT EXISTS successor_generation INTEGER NULL;

-- Rows written before this migration are finished rotations.
UPDATE refresh_token_rotations
   SET completed_at = rotated_at
 WHERE status = 'completed' AND completed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_refresh_token_rotations_status
    ON refresh_token_rotations(status, claimed_at);
