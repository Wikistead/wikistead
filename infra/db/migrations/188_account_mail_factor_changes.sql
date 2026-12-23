-- Migration 188: notices for two-factor changes (NIST SP 800-63B-4 §4): new recovery codes, factor
-- added, factor removed. Queued in the same transaction as the change.
-- `factor_kind` is set for the two factor notices. `device_label` is allowed on all four
-- two-factor notices; `remaining` only on recovery_code_used.
ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS factor_kind TEXT CHECK (factor_kind IN ('totp', 'passkey'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_token_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_token_by_purpose
  CHECK ((purpose IN ('signup_existing_account', 'password_changed', 'identity_linked', 'identity_unlinked', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed')) = (token IS NULL));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_recovery_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_recovery_by_purpose
  CHECK ((purpose = 'recovery_code_used') = (remaining IS NOT NULL)
         AND (purpose IN ('recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed') OR device_label IS NULL));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_factor_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_factor_by_purpose
  CHECK ((purpose IN ('factor_added', 'factor_removed')) = (factor_kind IS NOT NULL));
