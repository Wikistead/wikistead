-- IdP groups no longer confer tenant admin: anyone who can edit the group could take over the
-- tenant. Members who are admin through a group keep it as manual admins, so no tenant is left
-- without one. admin_origin stays until nothing reads it.
UPDATE members SET admin_origin = 'manual', updated_at = now()
WHERE role = 'admin' AND admin_origin = 'mapping';

-- The mappings are no longer evaluated.
DELETE FROM group_admin_mappings;
