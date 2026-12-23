-- Where a member's identity came from: 'oidc' or 'local'. OIDC members keep the IdP display name
-- (no override, to prevent impersonation). Unrelated to admin_origin.
ALTER TABLE members ADD COLUMN IF NOT EXISTS identity_source TEXT NOT NULL DEFAULT 'oidc';
