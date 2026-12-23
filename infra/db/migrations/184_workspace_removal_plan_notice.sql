-- Migration 184: set when a restored workspace could not keep its paid subscription and came back
-- on Free, so admins see a notice. Cleared when it is paid again, dismissed, or removed again.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS removal_plan_ended_at TIMESTAMPTZ;
