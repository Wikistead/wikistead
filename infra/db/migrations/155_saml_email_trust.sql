-- SAML counterpart of tenant_oidc.trust_email (154). SAML has no `email_verified` attribute, so
-- emailed invites can be accepted through SAML only when this is on. It does not affect domain
-- auto-enrolment.
ALTER TABLE tenant_saml ADD COLUMN trust_email BOOLEAN NOT NULL DEFAULT false;
