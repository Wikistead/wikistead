-- Migration 121: the permission model each API key is read by. Mapping old v1 verbs onto the v2
-- resource types would widen keys already issued, so v1 keys keep being evaluated by the v1 rule
-- against the v1 route table. No v1-to-v2 mapping exists.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS permission_model smallint NOT NULL DEFAULT 1;

-- A separate column: v2 values in `capabilities` would be read as verbs by the v1 rule, which
-- can fail open. Shape: {"pages": "read", "members": "write"}; an absent type is none. NULL = no
-- matrix, {} = narrowed to nothing. IF NOT EXISTS because this file once had another number and
-- some databases already have the columns.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS permissions jsonb;

COMMENT ON COLUMN api_keys.permission_model IS '1 = the six v1 verbs against the frozen route table; 2 = the resource-type matrix in `permissions`';
COMMENT ON COLUMN api_keys.permissions IS 'NULL = no matrix (v1, or unnarrowed); {} = narrowed to nothing; {"type": "read"|"write"} otherwise';
