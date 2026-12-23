-- Migration 212: workspace theme.
--
-- Holds keys only ({palette, font, radius, density}), validated against THEME_OPTIONS in @wikistead/types;
-- the web app maps keys to token values. NULL means the default theme. When the branding entitlement lapses
-- the value is kept and GET /branding just stops returning it.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS theme JSONB;
ALTER TABLE tenant_settings ADD CONSTRAINT tenant_settings_theme_is_object
  CHECK (theme IS NULL OR jsonb_typeof(theme) = 'object');
COMMENT ON COLUMN tenant_settings.theme IS 'NULL = default theme; keys only, validated server-side';

-- Promoted tenants have their own ns_<tenant>.tenant_settings copy, read unqualified, so add the column there too.
DO $$
DECLARE ns record;
BEGIN
  FOR ns IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'ns\_%' LOOP
    EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD COLUMN IF NOT EXISTS theme JSONB', ns.nspname);
    BEGIN
      EXECUTE format('ALTER TABLE IF EXISTS %I.tenant_settings ADD CONSTRAINT tenant_settings_theme_is_object CHECK (theme IS NULL OR jsonb_typeof(theme) = ''object'')', ns.nspname);
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END LOOP;
END $$;
