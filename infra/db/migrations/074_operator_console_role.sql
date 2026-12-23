-- Read role for the separately deployed operator console, so it never needs the admin DSN
-- (BYPASSRLS would expose every tenant table). operator_ro may SELECT operator_audit_log through
-- its own policy and INSERT into an access log. The app role still reads no rows of the ledger.
-- Ops create the login member out of band.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'operator_ro') THEN
    CREATE ROLE operator_ro NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

GRANT SELECT ON operator_audit_log TO operator_ro;
CREATE POLICY operator_console_read ON operator_audit_log
  FOR SELECT TO operator_ro USING (true);

-- Every console read is recorded here, outside the hash chain. operator_ro can only append; the
-- admin role reads it.
CREATE TABLE operator_console_access_log (
  id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sub     TEXT NOT NULL,          -- the verified operator subject (JWT sub)
  path    TEXT NOT NULL,          -- '/ledger' | '/ledger/verify'
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE operator_console_access_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_console_access_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE operator_console_access_log FROM app;
GRANT INSERT ON TABLE operator_console_access_log TO operator_ro;
GRANT USAGE ON SEQUENCE operator_console_access_log_id_seq TO operator_ro;
CREATE POLICY operator_console_access_append ON operator_console_access_log
  FOR INSERT TO operator_ro WITH CHECK (true);
