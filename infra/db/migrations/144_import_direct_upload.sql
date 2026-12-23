-- Migration 144: import archives upload directly to object storage, avoiding request-size limits.
-- `awaiting_upload` does not take the space's one-import slot, so an abandoned upload cannot lock
-- the space; the slot is taken when confirm moves the row to `queued`. `declared_bytes` is signed
-- into the upload URL, but confirm trusts only the object's real size.
ALTER TABLE imports DROP CONSTRAINT imports_status_check;
ALTER TABLE imports ADD CONSTRAINT imports_status_check
  CHECK (status IN ('awaiting_upload', 'queued', 'running', 'done', 'failed'));
ALTER TABLE imports ADD COLUMN upload_expires_at TIMESTAMPTZ;
ALTER TABLE imports ADD COLUMN declared_bytes BIGINT;
-- The sweep of expired uploads.
CREATE INDEX imports_awaiting_idx ON imports (upload_expires_at) WHERE status = 'awaiting_upload';
