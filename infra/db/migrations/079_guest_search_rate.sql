-- Guest search rate caps per share link and per anonymous session, to limit load on Meilisearch
-- and OpenFGA. NULL = unlimited.
ALTER TABLE tenant_settings ADD COLUMN abuse_search_rate_link_max INTEGER;
ALTER TABLE tenant_settings ADD COLUMN abuse_search_rate_session_max INTEGER;
