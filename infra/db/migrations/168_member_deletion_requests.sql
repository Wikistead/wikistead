-- Migration 168: account deletion requests with a thirty-day grace. `deletion_due_at` is stored so
-- the job acts on the date the confirmation mail promised. The member keeps full membership
-- during the grace.
ALTER TABLE members ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ;
ALTER TABLE members ADD COLUMN IF NOT EXISTS deletion_due_at TIMESTAMPTZ;

-- Both columns are set and cleared together.
ALTER TABLE members DROP CONSTRAINT IF EXISTS members_deletion_request_pair;
ALTER TABLE members ADD CONSTRAINT members_deletion_request_pair
  CHECK ((deletion_requested_at IS NULL) = (deletion_due_at IS NULL));

-- Index only scheduled rows.
CREATE INDEX IF NOT EXISTS members_deletion_due_idx ON members (deletion_due_at) WHERE deletion_due_at IS NOT NULL;
