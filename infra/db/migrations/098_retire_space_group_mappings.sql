-- Retire space-scope group mappings. Each mapping's assignment becomes an ordinary manual grant
-- with the same tuples, so nobody loses access; it can now be replaced like any hand-made grant.
-- Tenant-scope mappings are handled by later migrations.
UPDATE role_assignments SET origin = 'manual'
WHERE id IN (SELECT assignment_id FROM group_role_mappings WHERE resource_type = 'space')
  AND origin = 'mapping';

DELETE FROM group_role_mappings WHERE resource_type = 'space';
