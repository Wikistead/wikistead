-- External embeds are off by default. The server fetches only hosts listed here, after the page
-- view check and the SSRF guard.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS embed_providers TEXT[] NOT NULL DEFAULT '{}';
