-- When a connection last passed a test sign-in. Advisory only: the "Require SSO" confirmation warns
-- if never tested; nothing is gated on it.
ALTER TABLE tenant_oidc ADD COLUMN last_test_succeeded_at TIMESTAMPTZ;
ALTER TABLE tenant_saml ADD COLUMN last_test_succeeded_at TIMESTAMPTZ;
