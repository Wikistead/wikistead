-- Migration 179: outbox from the serving process to the operator ledger, which only the admin role
-- can write. Rows are queued in the same transaction as the change; `at` is the event time.
-- CHECKs limit actions and targets; no names, addresses or IPs. `app` can only INSERT.
CREATE TABLE IF NOT EXISTS operator_ledger_outbox (
  id         BIGSERIAL PRIMARY KEY,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT NOT NULL,
  at         TEXT NOT NULL,        -- ISO 8601, copied byte for byte (it is hashed)
  queued_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT operator_ledger_outbox_action CHECK (action IN ('account.deletion_requested', 'account.deletion_cancelled', 'account.erased')),
  CONSTRAINT operator_ledger_outbox_target CHECK (target ~ '^account:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  CONSTRAINT operator_ledger_outbox_actor CHECK (actor ~ '^(system|operator):[a-z0-9][a-z0-9._-]{0,63}$')
);

ALTER TABLE operator_ledger_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_ledger_outbox FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE operator_ledger_outbox FROM app;
GRANT INSERT ON TABLE operator_ledger_outbox TO app;
GRANT USAGE ON SEQUENCE operator_ledger_outbox_id_seq TO app;
DROP POLICY IF EXISTS operator_ledger_outbox_insert ON operator_ledger_outbox;
CREATE POLICY operator_ledger_outbox_insert ON operator_ledger_outbox FOR INSERT TO app WITH CHECK (true);
