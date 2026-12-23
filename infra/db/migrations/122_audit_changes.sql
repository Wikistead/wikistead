-- Record what changed in the audit log, not only that something did.
-- Nullable for good: the entry hash is over a positional array, so rows without `changes` must
-- keep hashing the same six elements (the app role cannot rewrite audit_log to fix a mistake).
-- `enqueueAudit` normalises {} to NULL.
ALTER TABLE audit_outbox ADD COLUMN IF NOT EXISTS changes JSONB;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS changes JSONB;
