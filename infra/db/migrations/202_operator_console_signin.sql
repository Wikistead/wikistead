-- Migration 202: operator console sign-in (a GitHub id in an allowlist plus a passkey).
-- Role operator_act may touch only these tables, and reads go through operator_ro, so neither side
-- can reach the other's data. A database write alone cannot create an operator: the console also
-- checks its own allowlist (fail-closed).
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'operator_act') THEN
    CREATE ROLE operator_act NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS operator_console_operators (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  github_id    BIGINT NOT NULL UNIQUE CHECK (github_id > 0),   -- numeric id, since logins can be recycled
  label        TEXT NOT NULL CHECK (label ~ '^[a-z0-9][a-z0-9._-]{0,31}$'), -- ledger handle, not a name or address
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS operator_console_passkeys (
  credential_id TEXT PRIMARY KEY,                              -- base64url
  operator_id   UUID NOT NULL REFERENCES operator_console_operators(id) ON DELETE CASCADE,
  public_key    BYTEA NOT NULL,                                -- COSE
  sign_count    BIGINT NOT NULL DEFAULT 0,
  transports    TEXT[] NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS operator_console_passkeys_operator_idx ON operator_console_passkeys (operator_id);

-- 256-bit, SHA-256 at rest, 15 minutes, single use.
CREATE TABLE IF NOT EXISTS operator_console_enrolments (
  token_hash   BYTEA PRIMARY KEY,
  operator_id  UUID NOT NULL REFERENCES operator_console_operators(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ
);

-- OAuth state (hashed) and PKCE verifier between redirect and callback.
CREATE TABLE IF NOT EXISTS operator_console_oauth_states (
  state_hash     BYTEA PRIMARY KEY,
  code_verifier  TEXT NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL
);

-- stage: 'github' may only run the passkey step; 'passkey' is fully signed in. Tokens are hashed;
-- verified_at supports step-up.
CREATE TABLE IF NOT EXISTS operator_console_sessions (
  token_hash             BYTEA PRIMARY KEY,
  operator_id            UUID NOT NULL REFERENCES operator_console_operators(id) ON DELETE CASCADE,
  stage                  TEXT NOT NULL CHECK (stage IN ('github', 'passkey')),
  csrf_hash              BYTEA NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at            TIMESTAMPTZ,
  challenge              TEXT,
  challenge_kind         TEXT CHECK (challenge_kind IN ('authenticate', 'register')),
  challenge_expires_at   TIMESTAMPTZ,
  CONSTRAINT operator_console_sessions_stage_verified CHECK ((stage = 'passkey') = (verified_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS operator_console_sessions_operator_idx ON operator_console_sessions (operator_id);

-- Grant only what sign-in needs, with forced RLS so a stray later GRANT reads nothing.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['operator_console_operators', 'operator_console_passkeys', 'operator_console_enrolments',
                           'operator_console_oauth_states', 'operator_console_sessions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM app', t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM operator_ro', t);
    EXECUTE format('DROP POLICY IF EXISTS operator_act_all ON %I', t);
    EXECUTE format('CREATE POLICY operator_act_all ON %I FOR ALL TO operator_act USING (true) WITH CHECK (true)', t);
  END LOOP;
END
$$;
GRANT SELECT ON TABLE operator_console_operators TO operator_act;
GRANT SELECT, INSERT ON TABLE operator_console_passkeys TO operator_act;
GRANT UPDATE (sign_count, last_used_at) ON TABLE operator_console_passkeys TO operator_act;
GRANT SELECT ON TABLE operator_console_enrolments TO operator_act;
GRANT UPDATE (used_at) ON TABLE operator_console_enrolments TO operator_act;
GRANT SELECT, INSERT, DELETE ON TABLE operator_console_oauth_states TO operator_act;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE operator_console_sessions TO operator_act;

-- Which workspace or account a view was about; NULL for aggregates.
ALTER TABLE operator_console_access_log ADD COLUMN IF NOT EXISTS target TEXT;
ALTER TABLE operator_console_access_log DROP CONSTRAINT IF EXISTS operator_console_access_log_target;
ALTER TABLE operator_console_access_log ADD CONSTRAINT operator_console_access_log_target
  CHECK (target IS NULL OR target ~ '^(workspace|account):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

-- Ledger sign-ins and passkey enrolments. `operator:gh-<id>` targets are not projected to any
-- workspace.
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_action;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_action
  CHECK (action IN ('account.deletion_requested', 'account.deletion_cancelled', 'account.erased', 'workspace.created',
                    'operator_console.signed_in', 'operator_console.passkey_enrolled'));
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_target;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_target
  CHECK (target ~ '^(account|workspace):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         OR target ~ '^operator:gh-[1-9][0-9]{0,19}$');

-- operator_act queues these facts through a function that rejects unknown or disabled operators.
CREATE OR REPLACE FUNCTION operator_console_record(p_action TEXT, p_operator_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE gh BIGINT;
BEGIN
  IF p_action NOT IN ('operator_console.signed_in', 'operator_console.passkey_enrolled') THEN
    RAISE EXCEPTION 'operator_console_record: action % is not a console fact', p_action;
  END IF;
  SELECT o.github_id INTO gh FROM public.operator_console_operators o WHERE o.id = p_operator_id AND o.disabled_at IS NULL;
  IF gh IS NULL THEN
    RAISE EXCEPTION 'operator_console_record: no enabled operator %', p_operator_id;
  END IF;
  INSERT INTO public.operator_ledger_outbox (actor, action, target, at)
  VALUES ('operator:gh-' || gh, p_action, 'operator:gh-' || gh,
          to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END
$$;
REVOKE ALL ON FUNCTION operator_console_record(TEXT, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operator_console_record(TEXT, UUID) TO operator_act;
