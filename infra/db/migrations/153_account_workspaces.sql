-- Migration 153: list the workspaces of a hosted account, the only cross-tenant read the runtime
-- role gets. It is a function rather than a grant on `members`: it accepts only `wacct_` subjects
-- and skips deactivated members. SECURITY DEFINER bypasses RLS, so search_path is fixed to prevent
-- shadowing.

CREATE INDEX IF NOT EXISTS members_sub_idx ON members (sub);

CREATE OR REPLACE FUNCTION account_workspaces(p_sub TEXT)
RETURNS TABLE (tenant_id TEXT, slug TEXT, name TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_sub IS NULL OR p_sub !~ '^wacct_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'account_workspaces: not an account subject' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN QUERY
    SELECT m.tenant_id, t.slug, s.display_name
      FROM public.members m
      JOIN public.tenants t ON t.id = m.tenant_id
      LEFT JOIN public.tenant_settings s ON s.tenant_id = m.tenant_id
     WHERE m.sub = p_sub
       AND m.deactivated_at IS NULL
     ORDER BY t.slug;
END
$$;

REVOKE ALL ON FUNCTION account_workspaces(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_workspaces(TEXT) TO app;
