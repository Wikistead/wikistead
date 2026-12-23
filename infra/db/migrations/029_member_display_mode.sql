-- Editor display mode at startup: 'live', 'source', or 'local' (this device's last choice, also
-- the NULL default). Only the member writes their row.
ALTER TABLE members ADD COLUMN editor_display_mode TEXT;
