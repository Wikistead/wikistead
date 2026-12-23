-- Migration 170: add the 'data_export' purge kind, for exports deleted along with the person.
-- These skip the grace period (`NO_GRACE_KINDS`). Later additions must start from this list.
ALTER TABLE storage_purge_outbox DROP CONSTRAINT IF EXISTS storage_purge_outbox_kind_check;
ALTER TABLE storage_purge_outbox ADD CONSTRAINT storage_purge_outbox_kind_check
  CHECK (kind IN ('attachment', 'space_icon', 'member_avatar', 'revision_body', 'import_archive', 'tenant_logo', 'data_export'));
