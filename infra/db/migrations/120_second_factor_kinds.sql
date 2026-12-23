-- Migration 120: which kinds of second factor the tenant requires. One column, so "not required,
-- but passkey only" cannot be expressed: 'off', 'any' (includes future kinds), 'passkey', 'totp'.
-- 'off' is not an empty set: enrolment stays open, otherwise the setting could never be turned on.
-- Backfilled from 118's column, which a later migration drops.
ALTER TABLE tenant_login_prefs
  ADD COLUMN IF NOT EXISTS second_factor_kinds TEXT NOT NULL DEFAULT 'off';

-- A CHECK rather than an enum type, as for `member_factors.kind` (117).
ALTER TABLE tenant_login_prefs
  DROP CONSTRAINT IF EXISTS tenant_login_prefs_second_factor_kinds_check;
ALTER TABLE tenant_login_prefs
  ADD CONSTRAINT tenant_login_prefs_second_factor_kinds_check
  CHECK (second_factor_kinds IN ('off', 'any', 'passkey', 'totp'));

UPDATE tenant_login_prefs
  SET second_factor_kinds = CASE WHEN second_factor_required THEN 'any' ELSE 'off' END
  WHERE second_factor_kinds = 'off' AND second_factor_required;
