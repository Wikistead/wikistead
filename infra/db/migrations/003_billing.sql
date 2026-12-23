-- Billing columns on tenants and the plan_events audit table.

-- Nullable: not every tenant has a Stripe customer.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT UNIQUE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT UNIQUE;

-- Plan change audit. The unique stripe_event_id makes webhook processing idempotent.
-- A global admin table, so no RLS.
CREATE TABLE IF NOT EXISTS plan_events (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id),
  event_type      TEXT NOT NULL,
  stripe_event_id TEXT NOT NULL UNIQUE,
  old_plan        TEXT,
  new_plan        TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON TABLE plan_events TO app;

-- Put the dev tenant on pro so local development is not limited by free plan caps.
UPDATE tenants SET plan = 'pro' WHERE slug = 'dev';
