-- Migration 116: spaces a narrowed API key may reach. NULL = not confined; an empty array reaches
-- nothing. Like `capabilities` (114), the column is part of the base schema, so the restriction always holds.
-- Not a join table: the list is read by key only, and entries for deleted spaces simply match
-- nothing.
ALTER TABLE api_keys ADD COLUMN space_ids text[];

COMMENT ON COLUMN api_keys.space_ids IS 'NULL = not confined by space; [] = confined to nothing';
