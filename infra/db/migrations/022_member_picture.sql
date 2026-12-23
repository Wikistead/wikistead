-- The OIDC picture claim, refreshed on login. Visible to other members. NULL means the client
-- draws an initials avatar.
ALTER TABLE members ADD COLUMN picture_url TEXT;
