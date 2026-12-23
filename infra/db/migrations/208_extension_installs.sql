-- Migration 208: workspace extensions.
-- extension_settings: switch for bundled extensions; no row means enabled.
-- extension_installs: the running version and its grant. An update needing a new grant waits in
-- pending_* until approved. The frame CSP is built from granted_domains, never the manifest.
-- The policy name `tenant_isolation` is required by namespace promotion.
CREATE TABLE IF NOT EXISTS extension_settings (
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  extension_id  TEXT NOT NULL,
  enabled       BOOLEAN NOT NULL,
  updated_by    TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, extension_id)
);
ALTER TABLE extension_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE extension_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON extension_settings
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE extension_settings TO app;

CREATE TABLE IF NOT EXISTS extension_installs (
  tenant_id             TEXT NOT NULL REFERENCES tenants(id),
  extension_id          TEXT NOT NULL,
  -- Id in the frame URL (/ext-frame/v1/<install_id>). Random.
  install_id            UUID NOT NULL DEFAULT gen_random_uuid(),
  version               TEXT NOT NULL,
  package_hash          TEXT NOT NULL,
  package_key           TEXT NOT NULL,
  manifest              JSONB NOT NULL,
  signature_key_id      TEXT NOT NULL,
  granted_capabilities  TEXT[] NOT NULL DEFAULT '{}',
  granted_scopes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  granted_domains       TEXT[] NOT NULL DEFAULT '{}',
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  pending_version       TEXT,
  pending_package_hash  TEXT,
  pending_package_key   TEXT,
  pending_manifest      JSONB,
  pending_signature_key_id TEXT,
  installed_by          TEXT NOT NULL,
  installed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by            TEXT NOT NULL,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, extension_id),
  CONSTRAINT extension_installs_pending_whole CHECK (
    (pending_version IS NULL) = (pending_package_hash IS NULL)
    AND (pending_version IS NULL) = (pending_package_key IS NULL)
    AND (pending_version IS NULL) = (pending_manifest IS NULL)
    AND (pending_version IS NULL) = (pending_signature_key_id IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS extension_installs_install_id ON extension_installs (install_id);
ALTER TABLE extension_installs ENABLE ROW LEVEL SECURITY;
ALTER TABLE extension_installs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON extension_installs
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE extension_installs TO app;
