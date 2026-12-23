-- Migration 174: the operator's register of privacy requests. A platform table; `app` has no access
-- except the verify function, and `operator_ro` can only SELECT.
-- Only a keyed hash of the address is stored. account_id has no FK: the record outlives an
-- erased account. acknowledge_due_at is 7 days from receipt, due_at 30 days from verification.
CREATE TABLE IF NOT EXISTS data_requests (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind               TEXT NOT NULL CHECK (kind IN ('access', 'portability', 'rectification', 'erasure', 'cessation', 'workspace_content')),
  state              TEXT NOT NULL DEFAULT 'received'
                       CHECK (state IN ('received', 'acknowledged', 'awaiting_verification', 'verified', 'forwarded', 'completed', 'refused')),
  email_hmac         TEXT NOT NULL CHECK (email_hmac ~ '^[0-9a-f]{64}$'),
  account_id         UUID,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledge_due_at TIMESTAMPTZ NOT NULL,
  acknowledged_at    TIMESTAMPTZ,
  verify_token_hash  TEXT,
  verify_expires_at  TIMESTAMPTZ,
  verified_at        TIMESTAMPTZ,
  due_at             TIMESTAMPTZ,
  forwarded_at       TIMESTAMPTZ,
  completed_at       TIMESTAMPTZ,
  handled_by         TEXT NOT NULL CHECK (char_length(handled_by) BETWEEN 1 AND 200),
  CONSTRAINT data_requests_verified_pair CHECK ((verified_at IS NULL) = (due_at IS NULL)),
  CONSTRAINT data_requests_token_pair CHECK ((verify_token_hash IS NULL) = (verify_expires_at IS NULL))
);
CREATE INDEX IF NOT EXISTS data_requests_email_idx ON data_requests (email_hmac);
CREATE INDEX IF NOT EXISTS data_requests_open_idx ON data_requests (received_at) WHERE completed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS data_requests_verify_token_key ON data_requests (verify_token_hash) WHERE verify_token_hash IS NOT NULL;

REVOKE ALL ON TABLE data_requests FROM app;
GRANT SELECT ON TABLE data_requests TO operator_ro;

-- Spends a verification link mailed to the address on record and starts the 30-day clock. NULL
-- for unknown, used or expired links alike.
CREATE OR REPLACE FUNCTION verify_data_request(p_token_hash TEXT)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  rid UUID;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash = '' THEN
    RETURN NULL;
  END IF;
  UPDATE public.data_requests
     SET state = 'verified', verified_at = now(), due_at = now() + interval '30 days',
         verify_token_hash = NULL, verify_expires_at = NULL
   WHERE verify_token_hash = p_token_hash AND verify_expires_at > now() AND state = 'awaiting_verification'
  RETURNING id INTO rid;
  RETURN rid;
END
$$;
REVOKE ALL ON FUNCTION verify_data_request(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION verify_data_request(TEXT) TO app;

-- Add the verification mail purpose.
ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify'));

-- Operator console lookup by exact normalised address. Returns only the id and subject; this is
-- operator_ro's only access to `accounts`.
CREATE OR REPLACE FUNCTION operator_lookup_account(p_email_normalized TEXT)
RETURNS TABLE (account_id UUID, sub TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT a.id, a.sub FROM public.accounts a WHERE a.email_normalized = p_email_normalized
$$;
REVOKE ALL ON FUNCTION operator_lookup_account(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operator_lookup_account(TEXT) TO operator_ro;
GRANT EXECUTE ON FUNCTION account_workspaces(TEXT) TO operator_ro;
