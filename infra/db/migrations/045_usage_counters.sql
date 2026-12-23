-- Usage ledger for metered resources. source_id makes recording idempotent across retries.
-- Allowances are defined in the entitlement layer, not here.
CREATE TABLE usage_counters (
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  resource     TEXT NOT NULL,                       -- open set: 'ai.tokens' | 'storage.bytes' | …
  period_start DATE NOT NULL,                        -- billing window start (monthly)
  source_id    TEXT NOT NULL,                        -- originating operation or outbox id
  amount       BIGINT NOT NULL,                      -- metered amount: requests | tokens | bytes
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A retried operation increments a resource only once.
  PRIMARY KEY (tenant_id, resource, source_id)
);

-- Usage in a window is SUM(amount) over (tenant, resource, period_start).
CREATE INDEX usage_counters_window ON usage_counters (tenant_id, resource, period_start);

ALTER TABLE usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_counters FORCE ROW LEVEL SECURITY;
-- USING also applies as WITH CHECK, so cross-tenant inserts are rejected.
CREATE POLICY tenant_isolation ON usage_counters
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE usage_counters TO app;
