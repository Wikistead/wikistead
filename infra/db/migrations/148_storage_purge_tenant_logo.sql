-- Migration 148: add the 'tenant_logo' purge kind, so a replaced logo survives the backup window
-- after a point-in-time restore. Later additions must start from this list (a test compares it
-- with the code).
ALTER TABLE storage_purge_outbox DROP CONSTRAINT IF EXISTS storage_purge_outbox_kind_check;
ALTER TABLE storage_purge_outbox ADD CONSTRAINT storage_purge_outbox_kind_check
  CHECK (kind IN ('attachment', 'space_icon', 'member_avatar', 'revision_body', 'import_archive', 'tenant_logo'));
