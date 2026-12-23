-- Migration 166: "sign-in method connected / disconnected" notices. No token; `provider` (id only,
-- never the external subject) is set exactly for these two purposes.
ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS provider TEXT CHECK (provider ~ '^[a-z][a-z0-9-]{0,31}$');
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_token_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_token_by_purpose
  CHECK ((purpose IN ('signup_existing_account', 'password_changed', 'identity_linked', 'identity_unlinked')) = (token IS NULL));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_provider_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_provider_by_purpose
  CHECK ((purpose IN ('identity_linked', 'identity_unlinked')) = (provider IS NOT NULL));
