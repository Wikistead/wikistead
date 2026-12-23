-- Migration 143: tenant-configurable revision retention. NULL adds no restriction.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS revision_retention_days INT;
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS revision_retention_max_versions INT;
ALTER TABLE tenant_settings ADD CONSTRAINT revision_retention_days_positive
  CHECK (revision_retention_days IS NULL OR revision_retention_days > 0);
ALTER TABLE tenant_settings ADD CONSTRAINT revision_retention_max_versions_positive
  CHECK (revision_retention_max_versions IS NULL OR revision_retention_max_versions > 0);

-- Namespace schemas copy tenant_settings only at promotion time, and the trigger below reads it
-- unqualified, so add the columns to every existing ns_ schema. Idempotent, and IF EXISTS keeps
-- one missing table from aborting the migration.
DO $$
DECLARE ns record;
BEGIN
  FOR ns IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'ns\_%' LOOP
    EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD COLUMN IF NOT EXISTS revision_retention_days INT', ns.nspname);
    EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD COLUMN IF NOT EXISTS revision_retention_max_versions INT', ns.nspname);
    BEGIN
      EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD CONSTRAINT revision_retention_days_positive CHECK (revision_retention_days IS NULL OR revision_retention_days > 0)', ns.nspname);
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD CONSTRAINT revision_retention_max_versions_positive CHECK (revision_retention_max_versions IS NULL OR revision_retention_max_versions > 0)', ns.nspname);
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END LOOP;
END $$;

-- Add the 'revision_body' purge kind.
ALTER TABLE storage_purge_outbox DROP CONSTRAINT IF EXISTS storage_purge_outbox_kind_check;
ALTER TABLE storage_purge_outbox ADD CONSTRAINT storage_purge_outbox_kind_check
  CHECK (kind IN ('attachment', 'space_icon', 'member_avatar', 'revision_body'));

-- Per-page cap: LEAST(200, tenant setting). The function reads tenant_settings unqualified so it
-- resolves in the inserting connection's schema. 200 mirrors REVISION_MAX_VERSIONS_CEILING
-- (revision-retention.ts); a test keeps them in sync.
CREATE OR REPLACE FUNCTION prune_revisions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM revisions
   WHERE page_id = NEW.page_id
     AND id NOT IN (
       SELECT id FROM revisions
        WHERE page_id = NEW.page_id
        ORDER BY created_at DESC, id DESC
        LIMIT LEAST(200, COALESCE(
          (SELECT revision_retention_max_versions FROM tenant_settings WHERE tenant_id = NEW.tenant_id),
          200
        ))
     );
  RETURN NULL; -- AFTER trigger: return value is ignored
END;
$$;
