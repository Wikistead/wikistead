-- Migration 134: deferred SCIM deactivation. A deactivate that must be refused (last admin, last
-- sign-in administrator) is recorded as pending and executed by a reconciler once safe. A pending
-- member stays fully active and billable.
-- A member is pending or deactivated, never both, so every writer of `deactivated_at` must clear
-- both pending columns in the same statement (a test checks).
ALTER TABLE members ADD COLUMN IF NOT EXISTS pending_scim_removal_at TIMESTAMPTZ;
ALTER TABLE members ADD COLUMN IF NOT EXISTS pending_scim_removal_reason TEXT
  CHECK (pending_scim_removal_reason IN ('last_admin', 'login_lockout'));

-- Named so a later migration can replace it.
ALTER TABLE members DROP CONSTRAINT IF EXISTS members_pending_xor_deactivated;
ALTER TABLE members ADD CONSTRAINT members_pending_xor_deactivated
  CHECK (deactivated_at IS NULL OR pending_scim_removal_at IS NULL);

-- The two pending columns are set and cleared together.
ALTER TABLE members DROP CONSTRAINT IF EXISTS members_pending_pair;
ALTER TABLE members ADD CONSTRAINT members_pending_pair
  CHECK ((pending_scim_removal_at IS NULL) = (pending_scim_removal_reason IS NULL));
