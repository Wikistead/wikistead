-- Guest publish and connect rate caps per fixed window (API_RATE_LIMIT_WINDOW_S), per share link
-- and per anonymous session. Set the session cap below the link cap so one guest cannot use up
-- the link's budget. NULL = unlimited.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_publish_rate_link_max INTEGER;    -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_publish_rate_session_max INTEGER; -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_connect_rate_link_max INTEGER;    -- NULL = unlimited
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS abuse_connect_rate_session_max INTEGER; -- NULL = unlimited
