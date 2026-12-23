-- Migration 200: plan grants and vouchers, beside the paid plan. The effective plan and Pro seats are the
-- higher of the paid and granted ones; `tenants.plan` stays the paid one. Written when a grant is issued or
-- a voucher is redeemed. Codes are stored hashed.
-- vouchers.tenant_id restricts a code to one workspace (others get 404). plan_grants.lapses_at is
-- when a grant stops counting. The grant in force is mirrored on tenants.grant_*.
CREATE TABLE IF NOT EXISTS vouchers (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash            TEXT NOT NULL UNIQUE,
  kind                 TEXT NOT NULL,
  plan                 TEXT NOT NULL,
  seats                INTEGER,
  duration_days        INTEGER,
  max_redemptions      INTEGER NOT NULL,
  redeemed_count       INTEGER NOT NULL DEFAULT 0,
  redeem_by            TIMESTAMPTZ NOT NULL,
  new_workspaces_only  BOOLEAN NOT NULL DEFAULT false,
  tenant_id            TEXT REFERENCES tenants(id) ON DELETE CASCADE,
  created_by           TEXT NOT NULL,
  note                 TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at           TIMESTAMPTZ,
  revoked_by           TEXT,
  CONSTRAINT vouchers_kind CHECK (kind IN ('single', 'named')),
  CONSTRAINT vouchers_plan CHECK (plan IN ('pro', 'team')),
  CONSTRAINT vouchers_seats CHECK ((plan = 'pro' AND seats IS NOT NULL AND seats BETWEEN 1 AND 10000) OR (plan = 'team' AND seats IS NULL)),
  CONSTRAINT vouchers_duration CHECK (duration_days IS NULL OR duration_days BETWEEN 1 AND 3650),
  CONSTRAINT vouchers_single_is_one CHECK (kind = 'named' OR max_redemptions = 1),
  CONSTRAINT vouchers_cap CHECK (max_redemptions BETWEEN 1 AND 100000),
  CONSTRAINT vouchers_count CHECK (redeemed_count BETWEEN 0 AND max_redemptions),
  CONSTRAINT vouchers_code_hash CHECK (code_hash ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS plan_grants (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan         TEXT NOT NULL,
  seats        INTEGER,
  starts_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at      TIMESTAMPTZ,
  lapses_at    TIMESTAMPTZ,
  source       TEXT NOT NULL,
  voucher_id   UUID REFERENCES vouchers(id) ON DELETE SET NULL,
  created_by   TEXT NOT NULL,
  reason       TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ,
  revoked_by   TEXT,
  settled_at   TIMESTAMPTZ,
  CONSTRAINT plan_grants_plan CHECK (plan IN ('pro', 'team')),
  CONSTRAINT plan_grants_seats CHECK ((plan = 'pro' AND seats IS NOT NULL AND seats BETWEEN 1 AND 10000) OR (plan = 'team' AND seats IS NULL)),
  CONSTRAINT plan_grants_source CHECK (source IN ('voucher', 'operator')),
  -- A voucher grant keeps its source if the voucher is deleted (SET NULL).
  CONSTRAINT plan_grants_voucher CHECK (source = 'voucher' OR voucher_id IS NULL),
  CONSTRAINT plan_grants_end CHECK (ends_at IS NULL OR ends_at >= starts_at),
  CONSTRAINT plan_grants_lapse CHECK ((ends_at IS NULL) = (lapses_at IS NULL) AND (lapses_at IS NULL OR lapses_at >= ends_at))
);
-- A grant stays open until reconcile settles it or a newer one supersedes it.
CREATE UNIQUE INDEX IF NOT EXISTS plan_grants_one_open ON plan_grants (tenant_id) WHERE settled_at IS NULL;
-- One redemption of a voucher per workspace.
CREATE UNIQUE INDEX IF NOT EXISTS plan_grants_voucher_once ON plan_grants (voucher_id, tenant_id) WHERE voucher_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS plan_grants_due ON plan_grants (lapses_at) WHERE settled_at IS NULL AND lapses_at IS NOT NULL;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS grant_id        UUID;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS grant_plan      TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS grant_seats     INTEGER;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS grant_ends_at   TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS grant_lapses_at TIMESTAMPTZ;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS grant_source    TEXT;
ALTER TABLE tenants DROP CONSTRAINT IF EXISTS tenants_grant_shape;
ALTER TABLE tenants ADD CONSTRAINT tenants_grant_shape CHECK (
  (grant_id IS NULL AND grant_plan IS NULL AND grant_seats IS NULL AND grant_ends_at IS NULL AND grant_lapses_at IS NULL AND grant_source IS NULL)
  OR (grant_id IS NOT NULL AND grant_plan IN ('pro', 'team') AND grant_source IN ('voucher', 'operator')
      AND ((grant_plan = 'pro') = (grant_seats IS NOT NULL)))
);

-- `app` redeems vouchers and may close an ended grant it supersedes. Revocation, direct grants
-- and settlement use the admin connection.
GRANT SELECT ON TABLE vouchers TO app;
GRANT UPDATE (redeemed_count) ON TABLE vouchers TO app;
GRANT SELECT, INSERT ON TABLE plan_grants TO app;
GRANT UPDATE (settled_at) ON TABLE plan_grants TO app;

-- Add the redemption fact to the operator ledger outbox.
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_action;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_action
  CHECK (action IN ('account.deletion_requested', 'account.deletion_cancelled', 'account.erased', 'workspace.created', 'plan_grant.redeemed'));
