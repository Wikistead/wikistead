-- Migration 189: which hosted account created a workspace, used for creation limits (memberships
-- would count workspaces one was merely invited to). A removed workspace counts until purged.
-- payment_pending: paid-start workspace awaiting its first Checkout; sign-in is refused.
-- Platform table without RLS; `app` may update only the pending flag and time.
CREATE TABLE IF NOT EXISTS account_workspace_creations (
  tenant_id        TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  account_id       UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  paid_start       BOOLEAN NOT NULL,
  payment_pending  BOOLEAN NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at     TIMESTAMPTZ,
  CONSTRAINT account_workspace_creations_pending_is_paid CHECK (NOT payment_pending OR paid_start),
  CONSTRAINT account_workspace_creations_activated_when_paid CHECK (activated_at IS NULL OR paid_start)
);
CREATE INDEX IF NOT EXISTS account_workspace_creations_account_idx ON account_workspace_creations (account_id);
CREATE INDEX IF NOT EXISTS account_workspace_creations_pending_idx ON account_workspace_creations (tenant_id) WHERE payment_pending;
GRANT SELECT, INSERT ON TABLE account_workspace_creations TO app;
GRANT UPDATE (payment_pending, activated_at) ON TABLE account_workspace_creations TO app;

-- Backfill. The creator's member row shares the tenant's created_at (same transaction); invited
-- admins joined later. All of these were free-path creations.
INSERT INTO account_workspace_creations (tenant_id, account_id, paid_start, payment_pending, created_at)
SELECT t.id, a.id, false, false, t.created_at
  FROM tenants t
  JOIN members m ON m.tenant_id = t.id AND m.role = 'admin' AND m.created_at = t.created_at
  JOIN accounts a ON a.sub = m.sub
ON CONFLICT (tenant_id) DO NOTHING;
