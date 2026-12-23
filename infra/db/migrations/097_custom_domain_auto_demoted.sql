-- Marks domains the sweep demoted, so it can restore them once DNS recovers. Pending domains that
-- were never verified are left alone: activating one needs an admin.
ALTER TABLE custom_domains ADD COLUMN auto_demoted_at TIMESTAMPTZ;
