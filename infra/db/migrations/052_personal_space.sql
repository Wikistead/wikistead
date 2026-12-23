-- Each member gets one personal space on first sign-in, marked by personal_owner_sub. Tenant
-- admins can still manage it. Personal spaces do not count toward maxSpaces.
ALTER TABLE spaces ADD COLUMN personal_owner_sub TEXT;

-- The unique index settles concurrent first logins.
CREATE UNIQUE INDEX spaces_personal_owner_uniq
  ON spaces (tenant_id, personal_owner_sub)
  WHERE personal_owner_sub IS NOT NULL;
