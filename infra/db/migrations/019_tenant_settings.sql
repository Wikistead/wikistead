-- Per-tenant branding settings, one row per tenant.

CREATE TABLE tenant_settings (
  tenant_id    TEXT NOT NULL REFERENCES tenants(id),
  -- accent_key is a key from ACCENT_PRESETS in @wikistead/types (NULL = default). display_name
  -- replaces the header wordmark.
  accent_key   TEXT,
  display_name TEXT,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id)
);

ALTER TABLE tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_settings
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE tenant_settings TO app;
