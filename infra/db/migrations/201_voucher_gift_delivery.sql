-- Migration 201: vouchers given as gifts, with a receive page and optional mail.
-- bound_to_recipients limits receipt to verified accounts listed in `recipients`. ends_on is an
-- alternative to duration_days; both NULL = no end. The mail carries the code as `token` and is
-- built at send time, so revoked or used-up gifts are not announced.
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS message             TEXT;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS sender_name         TEXT;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS recipients          TEXT[];
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS bound_to_recipients BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS ends_on             TIMESTAMPTZ;
ALTER TABLE vouchers DROP CONSTRAINT IF EXISTS vouchers_gift_shape;
ALTER TABLE vouchers ADD CONSTRAINT vouchers_gift_shape CHECK (
  (message IS NULL OR char_length(message) BETWEEN 1 AND 500)
  AND (sender_name IS NULL OR char_length(sender_name) BETWEEN 1 AND 80)
  AND (recipients IS NULL OR cardinality(recipients) BETWEEN 1 AND 50)
  AND (NOT bound_to_recipients OR recipients IS NOT NULL)
  AND (duration_days IS NULL OR ends_on IS NULL)
);

-- No FK on voucher_id: the removal sweep rejects cascading keys into `vouchers` from tables
-- without tenant_id. Rows for a missing voucher are dropped.
ALTER TABLE account_mail_outbox ADD COLUMN IF NOT EXISTS voucher_id UUID;
-- 188's constraints are replaced.
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account', 'reauth_account', 'recovery_code_used', 'recovery_codes_issued', 'factor_added', 'factor_removed', 'gift'));
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_voucher_by_purpose;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_voucher_by_purpose
  CHECK ((purpose = 'gift') = (voucher_id IS NOT NULL));

-- Erasure removes the account's address from gifts and revokes bound gifts left with no
-- recipient.
GRANT UPDATE (recipients, revoked_at, revoked_by) ON TABLE vouchers TO app;

-- Recipient addresses are redacted 90 days after a gift closes.
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS used_up_at TIMESTAMPTZ;
GRANT UPDATE (used_up_at) ON TABLE vouchers TO app;
GRANT UPDATE (created_by) ON TABLE plan_grants TO app;
