-- Guest page creation and attachment caps, per fixed window as in 066, and a per-file byte limit
-- checked at confirm time against the HeadObject size. NULL = unlimited. Members are not capped.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_create_page_link_max INTEGER;     -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_create_page_session_max INTEGER;  -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_attach_count_link_max INTEGER;    -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_attach_count_session_max INTEGER; -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_attach_guest_max_bytes BIGINT;    -- NULL = unlimited
