-- Per-tenant disclosure of break-glass actions, written in the same transaction as each operator
-- log entry, with its own hash chain. The tenant may only read it. actor is a stable pseudonym and
-- reason a fixed code, never free text that could name another customer.
CREATE TABLE IF NOT EXISTS tenant_transparency_log (
  -- No tenants FK: the history must outlive the tenant row.
  tenant_id  TEXT NOT NULL,
  seq        BIGINT NOT NULL,           -- per-tenant position in its own chain
  actor      TEXT NOT NULL,             -- stable operator pseudonym ('operator-<12hex>')
  action     TEXT NOT NULL,             -- action code, e.g. 'tenant.oidc_recovered'
  reason     TEXT NOT NULL,             -- fixed enum code ('support_ticket'|'incident'|...|'unspecified')
  target     TEXT NOT NULL DEFAULT '',
  at         TEXT NOT NULL,             -- ISO 8601 text, a hash input
  prev_hash  TEXT NOT NULL,
  hash       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, seq)
);
ALTER TABLE tenant_transparency_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_transparency_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_transparency_log
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT ON TABLE tenant_transparency_log TO app;
