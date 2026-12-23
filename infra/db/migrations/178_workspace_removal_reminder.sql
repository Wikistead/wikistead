-- Migration 178: set when the sweep queues the pre-purge reminder, so it is sent once. A restore
-- clears it.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS removal_reminder_enqueued_at TIMESTAMPTZ;
