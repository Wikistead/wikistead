# Runbook: a tenant is locked out of its own IdP (break-glass)

Use this when a tenant configured its **own** OIDC IdP
(`tenant_oidc`, enabled) and that IdP later **broke** (issuer down, cert/secret expired,
client deleted at the IdP). Symptom: **every** member of that one tenant fails to log in,
and the fix (the admin OIDC settings page) itself needs a login → no in-app recovery.

This is an **operator** action, not a tenant self-service path. There is deliberately no
HTTP recovery endpoint (that would be an unauthenticated backdoor). It needs operator DB
credentials (`DATABASE_ADMIN_URL`, the admin role — bypasses RLS, no tenant session).

## What it does / does not do
- **Does**: sets `tenant_oidc.enabled = false` for the named tenant. Login then falls back
  to the platform IdP if one is configured, or "no OIDC" otherwise, so members can get back in.
- **Does not**: clear the config (issuer/client/secret are **preserved** — the admin
  re-enables after fixing the IdP), mint any session, or grant/seat anyone. OpenFGA stays
  the authorization data; this only removes the broken login gate.

## Procedure
```sh
# Run where DATABASE_ADMIN_URL points at the tenant's database (admin role).
pnpm --filter @wikistead/server tenant:oidc-disable <tenantSlug> --by=<operator-name>
```
- `--by` records who performed the recovery in the audit event / log; defaults to the OS
  user if omitted.
- **Idempotent**: re-running when already disabled (or when the tenant has no OIDC config)
  is a safe no-op and emits no further audit event.

## Check the result
The command prints:

```
disabled tenant OIDC for "<slug>" — platform/none login restored.
```

The operator's logs get an audit line, and a `tenant.oidc_recovered` domain event fires for any
registered audit subscriber:

```
[break-glass] tenant.oidc_recovered tenant=<id> slug=<slug> operator=<who> at=<iso8601>
```

Then ask a member of that tenant to sign in through the fallback path.

## After recovery
The tenant admin, now able to log in, fixes the IdP and re-enables OIDC from
**/admin/oidc** (enabling re-runs the discovery `validateIssuer` check, so a still-broken
issuer is rejected before it can lock anyone out again).
