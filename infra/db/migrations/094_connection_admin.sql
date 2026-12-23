-- label: the login button text, shown only for custom OIDC connections.
-- preset: 'google', 'microsoft' or NULL.
-- subject_prefix: prefixes member subs of new connections; NULL keeps raw subs. Never changed,
-- as that would orphan the connection's members.
ALTER TABLE tenant_oidc ADD COLUMN label TEXT;
ALTER TABLE tenant_oidc ADD COLUMN preset TEXT;
ALTER TABLE tenant_oidc ADD COLUMN subject_prefix TEXT;
