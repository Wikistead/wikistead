-- Migration 147: add the 'import_archive' purge kind, for a staged archive whose delete failed.
-- The constraint is replaced, so later additions must start from this list (a test compares it
-- with the code).
ALTER TABLE storage_purge_outbox DROP CONSTRAINT IF EXISTS storage_purge_outbox_kind_check;
ALTER TABLE storage_purge_outbox ADD CONSTRAINT storage_purge_outbox_kind_check
  CHECK (kind IN ('attachment', 'space_icon', 'member_avatar', 'revision_body', 'import_archive'));
