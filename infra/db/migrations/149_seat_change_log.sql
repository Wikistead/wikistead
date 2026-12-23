-- Migration 149: who changed a tenant's paid seat count, and the outcome. Separate from the audit
-- log, which is a Business entitlement, so every paid plan has this record. One row per seat
-- count change; billing events are not recorded here. Global admin table, no RLS.
CREATE TABLE IF NOT EXISTS seat_change_log (
  id                   TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id),
  actor                TEXT NOT NULL,                                       -- 'user:<sub>' | 'api_key:<id>'
  previous_quantity    INTEGER NOT NULL,
  requested_quantity   INTEGER NOT NULL,
  outcome              TEXT NOT NULL CHECK (outcome IN ('succeeded', 'seat_floor_refused')),
  active_member_count  INTEGER,                                             -- set on a floor refusal
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS seat_change_log_tenant_idx ON seat_change_log (tenant_id, created_at);
GRANT SELECT, INSERT ON TABLE seat_change_log TO app;
