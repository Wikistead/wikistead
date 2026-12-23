-- Retire tenant-scope group mappings, as 098 did for spaces. The assignment is an ordinary group
-- assignment, so only the mapping row goes and no FGA tuple moves. The group name is copied onto
-- the assignment first, or the grant would display as "unknown group".
UPDATE role_assignments a SET group_name = m.group_name
FROM group_role_mappings m
WHERE a.id = m.assignment_id AND m.resource_type = 'tenant' AND a.group_name IS NULL;

UPDATE role_assignments SET origin = 'manual'
WHERE id IN (SELECT assignment_id FROM group_role_mappings WHERE resource_type = 'tenant')
  AND origin = 'mapping';

DELETE FROM group_role_mappings WHERE resource_type = 'tenant';

-- Converted rows now take part in "one principal, one role" like hand-made assignments.
-- The table stays until its readers (knownGroupNames, the space grant paths) are gone.
