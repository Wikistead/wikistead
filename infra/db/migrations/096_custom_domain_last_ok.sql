-- last_checked_at changes on every check, so it cannot time the grace period. last_ok_at moves
-- only on success. Backfilled from verified_at.
ALTER TABLE custom_domains ADD COLUMN last_ok_at TIMESTAMPTZ;
UPDATE custom_domains SET last_ok_at = verified_at WHERE status = 'verified' AND last_ok_at IS NULL;
