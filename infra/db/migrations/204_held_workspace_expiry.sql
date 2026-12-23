-- Migration 204: a workspace held for first payment is removed seven days after creation, after two
-- reminders (three days and 24 hours before). Removal waits at least a day after they are queued.
-- A payment before the sweep claims it cancels the removal.
-- Reminders use the account mail outbox. `workspace_id` is a plain id with no FK, which the removal
-- sweep requires; mail for an opened or removed workspace is dropped.
ALTER TABLE account_workspace_creations ADD COLUMN IF NOT EXISTS reminders_queued_at TIMESTAMPTZ;
ALTER TABLE account_workspace_creations ADD COLUMN IF NOT EXISTS held_expired_at     TIMESTAMPTZ;
ALTER TABLE account_workspace_creations DROP CONSTRAINT IF EXISTS account_workspace_creations_expired_is_held;
ALTER TABLE account_workspace_creations ADD CONSTRAINT account_workspace_creations_expired_is_held
  CHECK (held_expired_at IS NULL OR paid_start);
GRANT UPDATE (reminders_queued_at, held_expired_at) ON TABLE account_workspace_creations TO app;

ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS workspace_id TEXT;
ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS held_notice  TEXT CHECK (held_notice IN ('three_days', 'one_day'));
-- 201's constraints are replaced.
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed', 'gift', 'held_workspace_reminder'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_token_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_token_by_purpose
  CHECK ((purpose IN ('signup_existing_account', 'password_changed', 'identity_linked', 'identity_unlinked', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed', 'held_workspace_reminder')) = (token IS NULL));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_held_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_held_by_purpose
  CHECK ((purpose = 'held_workspace_reminder') = (workspace_id IS NOT NULL AND held_notice IS NOT NULL)
         AND (purpose = 'held_workspace_reminder' OR (workspace_id IS NULL AND held_notice IS NULL)));

-- Ledger fact `tenant.held_expired`, from the sweep or the account issuer. Replaces 200's
-- constraint.
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_action;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_action
  CHECK (action IN ('account.deletion_requested', 'account.deletion_cancelled', 'account.erased', 'workspace.created', 'plan_grant.redeemed', 'tenant.held_expired'));
