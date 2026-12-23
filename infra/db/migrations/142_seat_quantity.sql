-- Migration 142: paid seat count for per-seat billing, recorded by the Stripe webhook. NULL until
-- the first seat event; the resolver then uses the previous fixed value.
ALTER TABLE tenants     ADD COLUMN IF NOT EXISTS seat_quantity     INTEGER;
ALTER TABLE plan_events ADD COLUMN IF NOT EXISTS old_seat_quantity INTEGER;
ALTER TABLE plan_events ADD COLUMN IF NOT EXISTS new_seat_quantity INTEGER;
