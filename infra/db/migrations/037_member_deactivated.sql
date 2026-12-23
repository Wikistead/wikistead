-- Members over the seat cap after a downgrade are deactivated, not deleted, and reactivated on
-- upgrade. The FGA membership stays. NULL means active.
ALTER TABLE members ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ;
