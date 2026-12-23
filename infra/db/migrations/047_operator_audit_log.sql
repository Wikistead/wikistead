-- Append-only, hash-chained log of privileged operator actions such as break-glass OIDC
-- recovery. No tenant may see it: the app role has no grants and RLS is forced with no policy.
-- The admin role (BYPASSRLS) reads and writes one global chain. It stores no secrets.
CREATE TABLE operator_audit_log (
  seq       BIGINT PRIMARY KEY,    -- position in the global chain
  actor     TEXT NOT NULL,         -- 'operator:<id>'
  action    TEXT NOT NULL,         -- e.g. 'tenant.oidc_recovered'
  target    TEXT NOT NULL,         -- affected resource, e.g. 'tenant:<id>' ('' when not applicable)
  at        TEXT NOT NULL,         -- ISO 8601 text stored as hashed; a
                                   -- TIMESTAMPTZ round trip could change precision and break verification
  prev_hash TEXT NOT NULL,         -- previous entry's hash ('' for the genesis entry)
  hash      TEXT NOT NULL          -- sha256(prev_hash || canonical(core))
);

-- Default deny for any role without BYPASSRLS.
ALTER TABLE operator_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_audit_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE operator_audit_log FROM app;
