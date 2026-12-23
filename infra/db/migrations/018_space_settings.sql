-- Per-space settings (RLS as in 001_tenants.sql), deleted with the space.

CREATE TABLE space_settings (
  space_id   TEXT NOT NULL,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id),
  -- A preset key from ACCENT_PRESETS in @wikistead/types, validated on write. NULL inherits from
  -- the tenant.
  accent_key TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id),
  FOREIGN KEY (tenant_id, space_id) REFERENCES spaces(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE space_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE space_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON space_settings
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE space_settings TO app;
