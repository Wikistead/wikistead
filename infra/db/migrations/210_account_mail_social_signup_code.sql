-- Migration 210: sign-up verification code for providers whose email claim is not trusted.
--
-- Microsoft's `email` claim is whatever the directory administrator typed (nOAuth), so a Microsoft sign-up
-- confirms the address with a mailed 6-digit code. New purpose `social_signup_code`: `token` holds the code
-- until the mail is sent (the issuer keeps only an HMAC), `provider` names the provider for the mail text.
--
-- The earlier constraints are replaced rather than edited (applied migrations are checksummed). Expand only.
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed', 'social_signup_code'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_token_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_token_by_purpose
  CHECK ((purpose IN ('signup_existing_account', 'password_changed', 'identity_linked', 'identity_unlinked', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed')) = (token IS NULL));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_provider_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_provider_by_purpose
  CHECK ((purpose IN ('identity_linked', 'identity_unlinked', 'social_signup_code')) = (provider IS NOT NULL));
