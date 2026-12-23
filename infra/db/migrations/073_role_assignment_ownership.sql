-- The capability tuples an assignment itself created. Unassigning never deletes a tuple that
-- already existed, such as a prior direct grant; other role assignments are counted separately.
ALTER TABLE role_assignments ADD COLUMN owned_capabilities TEXT[] NOT NULL DEFAULT '{}';
