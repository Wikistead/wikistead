-- Migration 177: workspace removal sweep and billing columns, on `tenants` so restore and sweep
-- lock the same row.
-- removal_sweep_started_at: set when the sweep claims a workspace; restore requires it NULL.
-- removal_subscription_id: cancelled subscription, to re-subscribe on restore.
-- removal_billing_failed_at: the billing hook failed at request time.
-- removal_billing_failure_recorded_at: that failure was written to the operator ledger.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS removal_sweep_started_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS removal_subscription_id TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS removal_billing_failed_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS removal_billing_failure_recorded_at TIMESTAMPTZ;
