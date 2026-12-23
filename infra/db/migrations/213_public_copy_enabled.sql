-- Migration 213: whether visitors may copy this workspace's web-published pages into their own workspace.
--
-- On by default: the copy contains only what a visitor can already see (the published body and public
-- attachments). When off, the copy endpoint returns the same 404 as for any other non-copyable page.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS public_copy_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- Existing ns_<tenant> schemas copied tenant_settings at promotion time, so add the column there too.
DO $$
DECLARE ns record;
BEGIN
  FOR ns IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'ns\_%' LOOP
    EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD COLUMN IF NOT EXISTS public_copy_enabled BOOLEAN NOT NULL DEFAULT TRUE', ns.nspname);
  END LOOP;
END $$;
