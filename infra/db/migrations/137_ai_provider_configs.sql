-- Migration 137: per-tenant AI provider configuration. The policy must be named `tenant_isolation`:
-- namespace promotion finds tables by that name and would otherwise leave this one behind.
CREATE TABLE IF NOT EXISTS ai_provider_configs (
  tenant_id   TEXT PRIMARY KEY REFERENCES tenants(id),
  provider    TEXT NOT NULL CHECK (provider IN ('anthropic', 'openai')),
  api_key_enc TEXT NOT NULL,          -- encrypted (secret-crypto.ts), never returned
  model       TEXT,                   -- required by the provider adapters
                                       -- (apps/server/src/ai/providers.ts), which have no default
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE ai_provider_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_provider_configs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_provider_configs
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ai_provider_configs TO app;
