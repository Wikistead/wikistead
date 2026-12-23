-- Migration 146: Stripe events arrive out of order. An event older than `stripe_event_at` is
-- recorded but not applied. `created` has one-second resolution, so once a subscription has ended
-- (`stripe_ended_subscription_id`), later events for it are also dropped. Readers of plan_events
-- must filter `superseded = FALSE` to mean applied.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_event_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_ended_subscription_id TEXT;
ALTER TABLE plan_events ADD COLUMN IF NOT EXISTS superseded BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE plan_events ADD COLUMN IF NOT EXISTS stripe_created TIMESTAMPTZ;
