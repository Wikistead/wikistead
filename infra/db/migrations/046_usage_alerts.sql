-- Sends each usage alert once per (tenant, resource, period, threshold), even when concurrent
-- requests cross a threshold: the first insert wins (ON CONFLICT DO NOTHING).
CREATE TABLE usage_alerts (
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  resource     TEXT NOT NULL,
  period_start DATE NOT NULL,
  threshold    DOUBLE PRECISION NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, resource, period_start, threshold)
);

ALTER TABLE usage_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON usage_alerts
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE usage_alerts TO app;
