-- Migration 217: account mail and operator ledger CHECKs covering every value the code writes.
--
-- Migrations 200-204 and 210 each replaced the same CHECK constraints with their own additions, so the last
-- one to run dropped the others' values. This sets the union. Expand only.
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed', 'gift', 'held_workspace_reminder', 'social_signup_code'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_token_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_token_by_purpose
  CHECK ((purpose IN ('signup_existing_account', 'password_changed', 'identity_linked', 'identity_unlinked', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed', 'held_workspace_reminder')) = (token IS NULL));
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_action;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_action
  CHECK (action IN ('account.deletion_requested', 'account.deletion_cancelled', 'account.erased', 'workspace.created',
                    'plan_grant.redeemed', 'tenant.held_expired',
                    'operator_console.signed_in', 'operator_console.passkey_enrolled'));
