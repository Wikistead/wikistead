-- A verified domain can stop pointing here, which would break links in notification mail. A
-- periodic check demotes it after consecutive failures, so one DNS error does not.
ALTER TABLE custom_domains ADD COLUMN check_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE custom_domains ADD COLUMN last_checked_at TIMESTAMPTZ;
