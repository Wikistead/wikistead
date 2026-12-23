-- Migration 209: extension revocation list, and a storage purge kind for extension packages.
--
-- extension_revocations is platform-wide (no tenant): either a revoked signing key or one revoked version
-- of one extension. The app role only reads it; the operator writes it.
CREATE TABLE IF NOT EXISTS extension_revocations (
  id            BIGSERIAL PRIMARY KEY,
  key_id        TEXT,
  extension_id  TEXT,
  version       TEXT,
  reason        TEXT NOT NULL DEFAULT '',
  revoked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT extension_revocations_target CHECK (
    (key_id IS NOT NULL AND extension_id IS NULL AND version IS NULL)
    OR (key_id IS NULL AND extension_id IS NOT NULL AND version IS NOT NULL)
  )
);
GRANT SELECT ON TABLE extension_revocations TO app;

-- Add 'extension_package' to storage_purge_outbox.kind. The constraint is replaced as a whole, so a later
-- migration that adds a kind must start from this list.
ALTER TABLE storage_purge_outbox DROP CONSTRAINT IF EXISTS storage_purge_outbox_kind_check;
ALTER TABLE storage_purge_outbox ADD CONSTRAINT storage_purge_outbox_kind_check
  CHECK (kind IN ('attachment', 'space_icon', 'member_avatar', 'revision_body', 'import_archive', 'tenant_logo', 'data_export', 'extension_package'));
