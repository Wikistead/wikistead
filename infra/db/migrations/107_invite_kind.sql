-- Migration 107: which kind of identity an invite creates. Existing invites stay 'oidc'. A 'local'
-- invite sets a password at acceptance and requires an email, which becomes the sign-in identifier.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'oidc';
ALTER TABLE invites ADD CONSTRAINT invites_kind_check CHECK (kind IN ('oidc', 'local'));
ALTER TABLE invites ADD CONSTRAINT invites_local_needs_email CHECK (kind <> 'local' OR email IS NOT NULL);
