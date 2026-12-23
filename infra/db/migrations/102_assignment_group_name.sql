-- Remember the group name a grant was made with. A group's FGA id is a one-way hash of its name,
-- so a listing needs the name stored to display it, including for a group the IdP has not sent yet.
-- NULL for user principals and older rows; those still resolve through `members.groups`.
ALTER TABLE role_assignments ADD COLUMN IF NOT EXISTS group_name TEXT;

-- The reverse lookup reads distinct names per tenant; few rows carry one.
CREATE INDEX IF NOT EXISTS role_assignments_group_name_idx
  ON role_assignments (tenant_id, group_name) WHERE group_name IS NOT NULL;
