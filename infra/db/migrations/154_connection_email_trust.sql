-- Per-connection email trust. An OIDC invite is accepted only with `email_verified: true` (absent
-- means unverified). Some IdPs verify addresses but omit the claim, so an admin may declare this
-- connection trusted. Off by default.
ALTER TABLE tenant_oidc ADD COLUMN trust_email BOOLEAN NOT NULL DEFAULT false;
