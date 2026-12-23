-- Migration 205: operator activity numbers, support lookup and queue health.
-- Only a last-active date per person and workspace is stored (disclosed in the privacy policy),
-- plus daily totals, so past days of one person cannot be reconstructed. Operator reads are logged
-- in operator_console_access_log. operator_ro gets only functions returning counts, dates, plan
-- state and configuration, never content or member data.

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_active_on DATE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS last_active_on DATE;

CREATE TABLE IF NOT EXISTS platform_activity_daily (
  day                DATE PRIMARY KEY,
  active_people      INTEGER NOT NULL DEFAULT 0 CHECK (active_people >= 0),
  active_workspaces  INTEGER NOT NULL DEFAULT 0 CHECK (active_workspaces >= 0)
);
ALTER TABLE platform_activity_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_activity_daily FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE platform_activity_daily FROM PUBLIC;
REVOKE ALL ON TABLE platform_activity_daily FROM app;

-- Marks today's activity once per day. An account is touched only if it is a live member of the
-- named workspace. Returns nothing.
CREATE OR REPLACE FUNCTION record_member_activity(p_tenant_id TEXT, p_sub TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  today DATE := (now() AT TIME ZONE 'UTC')::date;
  moved INTEGER;
BEGIN
  IF p_tenant_id IS NULL OR p_sub IS NULL THEN
    RETURN;
  END IF;
  UPDATE public.tenants SET last_active_on = today
   WHERE id = p_tenant_id AND deleted_at IS NULL AND last_active_on IS DISTINCT FROM today;
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved > 0 THEN
    INSERT INTO public.platform_activity_daily (day, active_workspaces) VALUES (today, 1)
    ON CONFLICT (day) DO UPDATE SET active_workspaces = platform_activity_daily.active_workspaces + 1;
  END IF;
  IF p_sub ~ '^wacct_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    UPDATE public.accounts a SET last_active_on = today
     WHERE a.sub = p_sub AND a.last_active_on IS DISTINCT FROM today
       AND EXISTS (SELECT 1 FROM public.members m
                    WHERE m.tenant_id = p_tenant_id AND m.sub = p_sub AND m.deactivated_at IS NULL);
    GET DIAGNOSTICS moved = ROW_COUNT;
    IF moved > 0 THEN
      INSERT INTO public.platform_activity_daily (day, active_people) VALUES (today, 1)
      ON CONFLICT (day) DO UPDATE SET active_people = platform_activity_daily.active_people + 1;
    END IF;
  END IF;
END
$$;

-- People and workspaces active today, in 7 and in 30 days (UTC).
CREATE OR REPLACE FUNCTION operator_metrics_activity()
RETURNS TABLE (people_1d BIGINT, people_7d BIGINT, people_30d BIGINT, workspaces_1d BIGINT, workspaces_7d BIGINT, workspaces_30d BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH d AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today)
  SELECT
    (SELECT count(*) FROM public.accounts, d WHERE last_active_on = d.today),
    (SELECT count(*) FROM public.accounts, d WHERE last_active_on > d.today - 7),
    (SELECT count(*) FROM public.accounts, d WHERE last_active_on > d.today - 30),
    (SELECT count(*) FROM public.tenants, d WHERE deleted_at IS NULL AND last_active_on = d.today),
    (SELECT count(*) FROM public.tenants, d WHERE deleted_at IS NULL AND last_active_on > d.today - 7),
    (SELECT count(*) FROM public.tenants, d WHERE deleted_at IS NULL AND last_active_on > d.today - 30)
$$;

-- Active people and workspaces per day, at most 400 days.
CREATE OR REPLACE FUNCTION operator_metrics_activity_daily(p_from DATE, p_to DATE)
RETURNS TABLE (day DATE, active_people BIGINT, active_workspaces BIGINT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 400 THEN
    RAISE EXCEPTION 'operator_metrics_activity_daily: the window must be 0..400 days';
  END IF;
  RETURN QUERY
  SELECT g::date, coalesce(a.active_people, 0)::bigint, coalesce(a.active_workspaces, 0)::bigint
  FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') AS g
  LEFT JOIN public.platform_activity_daily a ON a.day = g::date
  ORDER BY 1;
END
$$;

-- Find workspaces by slug or domain prefix (3+ characters), id or Stripe customer id. At most 50.
CREATE OR REPLACE FUNCTION operator_find_workspaces(p_q TEXT, p_limit INTEGER)
RETURNS TABLE (
  id TEXT, slug TEXT, custom_domain TEXT, display_name TEXT, plan TEXT, created_at TIMESTAMPTZ, last_active_on DATE,
  removal_requested_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  q TEXT := lower(btrim(coalesce(p_q, '')));
  lim INTEGER := least(greatest(coalesce(p_limit, 20), 1), 50);
BEGIN
  IF char_length(q) < 3 OR char_length(q) > 253 THEN
    RAISE EXCEPTION 'operator_find_workspaces: the query must be 3..253 characters';
  END IF;
  RETURN QUERY
  SELECT t.id, t.slug, t.custom_domain, s.display_name, t.plan, t.created_at, t.last_active_on, t.deleted_at
  FROM public.tenants t
  LEFT JOIN public.tenant_settings s ON s.tenant_id = t.id
  WHERE t.id = btrim(p_q)
     OR t.stripe_customer_id = btrim(p_q)
     OR left(lower(t.slug), char_length(q)) = q
     OR left(lower(coalesce(t.custom_domain, '')), char_length(q)) = q
  ORDER BY t.slug
  LIMIT lim;
END
$$;

-- One workspace's numbers and settings.
CREATE OR REPLACE FUNCTION operator_workspace_detail(p_id TEXT)
RETURNS TABLE (
  id TEXT, slug TEXT, custom_domain TEXT, display_name TEXT, isolation TEXT, plan TEXT, pending_plan TEXT, pending_plan_at TIMESTAMPTZ,
  seat_quantity INTEGER, stripe_customer_id TEXT, stripe_subscription_id TEXT, created_at TIMESTAMPTZ, last_active_on DATE,
  removal_requested_at TIMESTAMPTZ, members_billable BIGINT, members_admins BIGINT, members_deactivated BIGINT,
  oidc_enabled BOOLEAN, saml_enabled BOOLEAN, scim_active BOOLEAN, verified_domains BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT t.id, t.slug, t.custom_domain, s.display_name, t.isolation, t.plan, t.pending_plan, t.pending_plan_at,
         t.seat_quantity, t.stripe_customer_id, t.stripe_subscription_id, t.created_at, t.last_active_on, t.deleted_at,
         (SELECT count(*) FROM public.members m WHERE m.tenant_id = t.id AND m.deactivation_reason IS DISTINCT FROM 'scim'),
         (SELECT count(*) FROM public.members m WHERE m.tenant_id = t.id AND m.deactivated_at IS NULL AND m.role = 'admin'),
         (SELECT count(*) FROM public.members m WHERE m.tenant_id = t.id AND m.deactivated_at IS NOT NULL),
         EXISTS (SELECT 1 FROM public.tenant_oidc o WHERE o.tenant_id = t.id AND o.enabled),
         EXISTS (SELECT 1 FROM public.tenant_saml x WHERE x.tenant_id = t.id AND x.enabled),
         EXISTS (SELECT 1 FROM public.scim_tokens k WHERE k.tenant_id = t.id AND k.revoked_at IS NULL),
         (SELECT count(*) FROM public.custom_domains c WHERE c.tenant_id = t.id AND c.status = 'verified')
  FROM public.tenants t
  LEFT JOIN public.tenant_settings s ON s.tenant_id = t.id
  WHERE t.id = p_id
$$;

-- One account by exact normalised address. The address is not returned.
CREATE OR REPLACE FUNCTION operator_account_detail(p_email_normalized TEXT)
RETURNS TABLE (
  account_id UUID, created_at TIMESTAMPTZ, suspended_at TIMESTAMPTZ, deletion_requested_at TIMESTAMPTZ, deletion_due_at TIMESTAMPTZ,
  second_factor BOOLEAN, last_active_on DATE
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT a.id, a.created_at, a.suspended_at, a.deletion_requested_at, a.deletion_due_at,
         EXISTS (SELECT 1 FROM public.account_factors f WHERE f.account_id = a.id AND f.confirmed_at IS NOT NULL),
         a.last_active_on
  FROM public.accounts a
  WHERE a.email_normalized = p_email_normalized
$$;

-- An account's live workspaces and its role in each.
CREATE OR REPLACE FUNCTION operator_account_workspaces(p_account_id UUID)
RETURNS TABLE (tenant_id TEXT, slug TEXT, display_name TEXT, is_admin BOOLEAN, last_active_on DATE)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT t.id, t.slug, s.display_name, m.role = 'admin', t.last_active_on
  FROM public.accounts a
  JOIN public.members m ON m.sub = a.sub AND m.deactivated_at IS NULL
  JOIN public.tenants t ON t.id = m.tenant_id
  LEFT JOIN public.tenant_settings s ON s.tenant_id = t.id
  WHERE a.id = p_account_id
  ORDER BY t.slug
$$;

-- Queue sizes and oldest ages.
CREATE OR REPLACE FUNCTION operator_health_queues()
RETURNS TABLE (queue TEXT, backlog BIGINT, oldest_seconds BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT q.queue, q.backlog, CASE WHEN q.oldest IS NULL THEN NULL ELSE extract(epoch FROM now() - q.oldest)::bigint END
  FROM (
    SELECT 'operator_ledger_outbox' AS queue, count(*) AS backlog, min(queued_at) AS oldest FROM public.operator_ledger_outbox
    UNION ALL SELECT 'account_mail_outbox', count(*), min(created_at) FROM public.account_mail_outbox
    UNION ALL SELECT 'email_outbox', count(*), min(created_at) FROM public.email_outbox
    UNION ALL SELECT 'search_outbox', count(*), min(created_at) FROM public.search_outbox
    UNION ALL SELECT 'fga_tuple_outbox', count(*), min(created_at) FROM public.fga_tuple_outbox
    UNION ALL SELECT 'storage_purge_outbox', count(*), min(created_at) FROM public.storage_purge_outbox
    UNION ALL SELECT 'webhook_outbox', count(*), min(created_at) FROM public.webhook_outbox
    UNION ALL SELECT 'audit_outbox', count(*), min(created_at) FROM public.audit_outbox
  ) q
$$;

REVOKE ALL ON FUNCTION record_member_activity(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_metrics_activity() FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_metrics_activity_daily(DATE, DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_find_workspaces(TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_workspace_detail(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_account_detail(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_account_workspaces(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_health_queues() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_member_activity(TEXT, TEXT) TO app;
GRANT EXECUTE ON FUNCTION operator_metrics_activity() TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_metrics_activity_daily(DATE, DATE) TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_find_workspaces(TEXT, INTEGER) TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_workspace_detail(TEXT) TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_account_detail(TEXT) TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_account_workspaces(UUID) TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_health_queues() TO operator_ro;
