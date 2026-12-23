-- Migration 172: webhook delivery per endpoint. The outbox row is only the event; the drain fans
-- it out into one delivery per endpoint with its own retries, so one failing endpoint does not
-- cause resends to the others.
-- A global queue without RLS. No FK to webhooks, which may live in a tenant's own schema, so
-- deleteWebhook removes deliveries itself.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id               TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id        TEXT NOT NULL,
  webhook_id       TEXT NOT NULL,
  event_id         TEXT NOT NULL,   -- webhook_outbox id, sent as X-Wikistead-Delivery; stable across retries
  event_type       TEXT NOT NULL,
  payload          JSONB NOT NULL,  -- the event body
  attempts         INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'failed', 'canceled')),
  first_attempt_at TIMESTAMPTZ,     -- NULL until first attempted
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at       TIMESTAMPTZ,
  last_status      TEXT,            -- status or error class, never the body
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (webhook_id, event_id)     -- makes fan-out idempotent
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_claim_idx ON webhook_deliveries (status, claimed_at, next_attempt_at);
CREATE INDEX IF NOT EXISTS webhook_deliveries_hook_idx ON webhook_deliveries (webhook_id, status);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE webhook_deliveries TO app;

-- disabled_reason: 'manual' (admin) or 'failing' (failed continuously for about a day).
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS disabled_reason TEXT CHECK (disabled_reason IN ('manual', 'failing'));
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS last_failure TEXT;

-- Previously only auto-disable deactivated hooks, so inactive rows are 'failing'.
UPDATE webhooks SET disabled_reason = 'failing', disabled_at = now() WHERE active = FALSE AND disabled_reason IS NULL;
