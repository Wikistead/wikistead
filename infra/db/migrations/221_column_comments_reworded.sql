-- Brings the column descriptions of databases created by older releases up to date with the text the
-- earlier migrations set today. On a fresh install it repeats what those migrations just set.
COMMENT ON COLUMN api_keys.expires_at IS 'NULL = never expires';
COMMENT ON COLUMN tenant_settings.api_key_max_age_days IS 'NULL = no ceiling on requested key lifetime';
COMMENT ON COLUMN api_keys.capabilities IS 'NULL = not narrowed; [] = narrowed to nothing';
COMMENT ON COLUMN api_keys.space_ids IS 'NULL = not confined by space; [] = confined to nothing';
COMMENT ON COLUMN api_keys.permission_model IS '1 = the six v1 verbs against the frozen route table; 2 = the resource-type matrix in `permissions`';
COMMENT ON COLUMN api_keys.permissions IS 'NULL = no matrix (v1, or unnarrowed); {} = narrowed to nothing; {"type": "read"|"write"} otherwise';
COMMENT ON COLUMN tenant_settings.theme IS 'NULL = default theme; keys only, validated server-side';
