-- Migration 118: whether the tenant requires a second factor. Off by default so existing members
-- are not locked out. The guards are in the routes because they depend on other rows: enabling
-- needs an admin with a confirmed factor (admin-login-methods.ts), and that last admin may not
-- remove it while the requirement is on (second-factor.ts).
ALTER TABLE tenant_login_prefs
  ADD COLUMN IF NOT EXISTS second_factor_required BOOLEAN NOT NULL DEFAULT FALSE;
