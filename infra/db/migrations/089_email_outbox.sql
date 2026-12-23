-- Global mail queue without RLS, claimed through db/outbox-lease.ts. Rows hold ids and routing
-- only: the message is built at send time after authorization checks, so a queued row cannot leak
-- after access is revoked. Failures retry with backoff, then drop. fold_key lets due rows for the
-- same recipient and resource be sent as one message.
CREATE TABLE IF NOT EXISTS email_outbox (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id       TEXT NOT NULL,
  member_sub      TEXT NOT NULL,             -- recipient; address resolved at send time
  class           TEXT NOT NULL,             -- 'mention' (immediate) | 'digest'
  notification_id TEXT,                      -- immediate mail: source notifications row
  fold_key        TEXT,                      -- immediate collapse key; NULL for digest
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_outbox_claim_idx ON email_outbox (claimed_at, next_attempt_at);
CREATE INDEX IF NOT EXISTS email_outbox_fold_idx ON email_outbox (fold_key, next_attempt_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE email_outbox TO app;
