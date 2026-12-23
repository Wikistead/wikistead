-- Migration 145: addresses that bounced or complained, and "could not be delivered" marks.
-- email_suppressions is a platform table (no RLS) so no workspace mails such an address from the
-- shared domain. An address is suppressed while released_at is NULL or older than last_event_at,
-- so a delayed retry of an old event cannot undo an operator's release.
CREATE TABLE IF NOT EXISTS email_suppressions (
  address       TEXT PRIMARY KEY,                                   -- trimmed, lower-cased; no plus-tag or dot folding
  reason        TEXT NOT NULL CHECK (reason IN ('bounce', 'complaint')),
  first_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_event_at TIMESTAMPTZ NOT NULL,                               -- the SES event's own timestamp
  released_at   TIMESTAMPTZ,                                        -- set on operator release
  events        INTEGER NOT NULL DEFAULT 1
);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE email_suppressions TO app;

-- Per-tenant delivery failure marks, shown to that tenant's admins only.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS mail_undeliverable_at TIMESTAMPTZ;
ALTER TABLE members ADD COLUMN IF NOT EXISTS mail_undeliverable_at TIMESTAMPTZ;
