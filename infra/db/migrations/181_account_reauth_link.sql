-- Migration 181: accounts without a password prove themselves by mailed link before changing how
-- they sign in (purpose `reauth_account`). Only the two purpose lists widen.
ALTER TABLE account_tokens DROP CONSTRAINT IF EXISTS account_tokens_purpose_check;
ALTER TABLE account_tokens ADD CONSTRAINT account_tokens_purpose_check
  CHECK (purpose IN ('verify_signup', 'reset', 'unlock', 'delete_account', 'export_account', 'reauth_account'));

ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account'));
