-- Migration 114: capabilities of a narrowed API key. NULL = not narrowed; an empty array reaches
-- nothing. The column is part of the base schema so a narrowed key stays refused
-- whatever is installed. With no `registerNarrowedKeyGate`, narrowed keys are refused outright.
ALTER TABLE api_keys ADD COLUMN capabilities text[];

COMMENT ON COLUMN api_keys.capabilities IS 'NULL = not narrowed; [] = narrowed to nothing';
