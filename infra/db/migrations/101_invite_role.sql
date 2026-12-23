-- An invite may carry a tenant-scope custom role, assigned in the same transaction that seats the
-- member, in addition to the mandatory tier. If the role was deleted before acceptance (SET NULL),
-- the person is seated with their tier and the dropped role is audited.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS role_id TEXT REFERENCES roles(id) ON DELETE SET NULL;
