-- Migration 180: a hosted account downloads its own data.
-- 1. Mailed proof for accounts without a password (purpose `export_account`), as in 176.
ALTER TABLE account_tokens DROP CONSTRAINT IF EXISTS account_tokens_purpose_check;
ALTER TABLE account_tokens ADD CONSTRAINT account_tokens_purpose_check
  CHECK (purpose IN ('verify_signup', 'reset', 'unlock', 'delete_account', 'export_account'));

ALTER TABLE account_mail_outbox DROP CONSTRAINT IF EXISTS account_mail_outbox_purpose_check;
ALTER TABLE account_mail_outbox ADD CONSTRAINT account_mail_outbox_purpose_check
  CHECK (purpose IN ('verify_signup', 'signup_existing_account', 'reset', 'unlock', 'password_changed', 'identity_linked', 'identity_unlinked', 'data_request_verify', 'delete_account', 'export_account'));

-- 2. The account's own events, via a function since `app` cannot read account_events. Never
-- returns ip_hash.
CREATE OR REPLACE FUNCTION account_export_events(p_account UUID)
RETURNS TABLE (kind TEXT, at TIMESTAMPTZ, detail JSONB)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_account IS NULL THEN
    RAISE EXCEPTION 'account_export_events: no account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT e.kind, e.at, e.detail FROM public.account_events e WHERE e.account_id = p_account ORDER BY e.at, e.id;
END
$$;
REVOKE ALL ON FUNCTION account_export_events(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_export_events(UUID) TO app;

-- 3. The account's data requests, without email_hmac, verify_token_hash or handled_by.
CREATE OR REPLACE FUNCTION account_export_data_requests(p_account UUID)
RETURNS TABLE (
  id UUID, kind TEXT, state TEXT, received_at TIMESTAMPTZ, acknowledged_at TIMESTAMPTZ, verified_at TIMESTAMPTZ,
  due_at TIMESTAMPTZ, forwarded_at TIMESTAMPTZ, completed_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_account IS NULL THEN
    RAISE EXCEPTION 'account_export_data_requests: no account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT r.id, r.kind, r.state, r.received_at, r.acknowledged_at, r.verified_at, r.due_at, r.forwarded_at, r.completed_at
      FROM public.data_requests r WHERE r.account_id = p_account ORDER BY r.received_at, r.id;
END
$$;
REVOKE ALL ON FUNCTION account_export_data_requests(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_export_data_requests(UUID) TO app;
