-- Migration 187: notice when a recovery code is used to sign in (NIST SP 800-63B-4 §4.2), queued
-- in the same transaction that spends the code. No token.
-- device_label is the coarse browser label, never a raw User-Agent or IP; remaining is the number
-- of unused codes.
ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS device_label TEXT CHECK (char_length(device_label) BETWEEN 1 AND 64);
ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS remaining INTEGER CHECK (remaining >= 0);
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account', 'recovery_code_used'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_token_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_token_by_purpose
  CHECK ((purpose IN ('signup_existing_account', 'password_changed', 'identity_linked', 'identity_unlinked', 'recovery_code_used')) = (token IS NULL));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_recovery_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_recovery_by_purpose
  CHECK ((purpose = 'recovery_code_used') = (remaining IS NOT NULL) AND (purpose = 'recovery_code_used' OR device_label IS NULL));
