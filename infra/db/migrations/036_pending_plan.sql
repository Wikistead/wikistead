-- Pending plan downgrade. plan keeps the old value during the grace period, then a batch job
-- applies pending_plan. Upgrades apply immediately and clear it.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pending_plan    TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS pending_plan_at TIMESTAMPTZ;
