-- Outbound webhooks. The HMAC secret is encrypted rather than hashed because signing needs it,
-- and is never returned after creation. Repeated delivery failures deactivate a hook. The
-- namespace promotion driver relies on the tenant_isolation policy name.
CREATE TABLE IF NOT EXISTS webhooks (
  id            TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id),
  url           TEXT NOT NULL,
  secret_enc    TEXT NOT NULL,                 -- encrypted HMAC secret
  event_filter  TEXT[],                        -- NULL = all events, else allowed DomainEvent types
  active        BOOLEAN NOT NULL DEFAULT TRUE,  -- auto-disabled after N consecutive failures
  failure_count INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhooks_tenant_idx ON webhooks (tenant_id, active);
ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhooks
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE webhooks TO app;

-- Global delivery queue without RLS, claimed with FOR UPDATE SKIP LOCKED. Rows are enqueued in
-- the operation's transaction (at-least-once). The payload holds ids, type, actor and time only,
-- never titles or content.
CREATE TABLE IF NOT EXISTS webhook_outbox (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id       TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_outbox_claim_idx ON webhook_outbox (claimed_at, next_attempt_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE webhook_outbox TO app;
