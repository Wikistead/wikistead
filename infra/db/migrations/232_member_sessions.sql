-- Migration 232: member sessions are rows, not Valkey keys.
--
-- `id_hash` is the SHA-256 of the cookie value, so neither the table nor a backup of it holds a usable cookie.
-- `data` carries what the sign-in recorded (role, groups, door, device); times and the owner are columns because
-- expiry and revocation read them.
--
-- The table is always this one, in `public`: a promoted workspace's sessions stay here, because a session is looked
-- up before anything else is known about it. The policy is therefore not named `tenant_isolation`, which is how
-- namespace promotion finds the tables it copies.
CREATE TABLE member_sessions (
  id_hash       BYTEA PRIMARY KEY CHECK (octet_length(id_hash) = 32),
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sub           TEXT NOT NULL,
  data          JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL,
  last_seen_at  TIMESTAMPTZ NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX member_sessions_member_idx ON member_sessions (tenant_id, sub);

ALTER TABLE member_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY member_sessions_tenant ON member_sessions
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_sessions TO app;

-- The one read that crosses workspaces: the row behind a cookie, by the hash of its 256-bit random value. The request
-- hook needs it to refuse a cookie that belongs to another workspace. SECURITY DEFINER bypasses RLS, so search_path is
-- fixed to prevent shadowing.
CREATE FUNCTION member_session_by_hash(p_id_hash BYTEA)
RETURNS SETOF member_sessions
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT * FROM public.member_sessions WHERE id_hash = p_id_hash
$$;
REVOKE ALL ON FUNCTION member_session_by_hash(BYTEA) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION member_session_by_hash(BYTEA) TO app;
