-- Migration 183: the operator ledger records workspace creation. The target is `workspace:<uuid>`,
-- not `tenant:<uuid>`, which would show in the workspace's Access Transparency view as operator
-- access.
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_action;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_action
  CHECK (action IN ('account.deletion_requested', 'account.deletion_cancelled', 'account.erased', 'workspace.created'));
ALTER TABLE operator_ledger_outbox DROP CONSTRAINT IF EXISTS operator_ledger_outbox_target;
ALTER TABLE operator_ledger_outbox ADD CONSTRAINT operator_ledger_outbox_target
  CHECK (target ~ '^(account|workspace):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
