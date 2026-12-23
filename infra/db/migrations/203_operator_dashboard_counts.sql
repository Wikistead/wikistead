-- Migration 203: operator dashboard counts and warnings. operator_ro gets no table access: numbers
-- come from SECURITY DEFINER functions returning aggregates only, never names or ids.
-- Plan numbers use `tenants.plan`; grants are not counted.

-- Headline counts. Billable members follow billableMemberCount (auth/invites.ts).
CREATE OR REPLACE FUNCTION operator_metrics_overview()
RETURNS TABLE (
  accounts_total            BIGINT,
  accounts_suspended        BIGINT,
  accounts_deletion_pending BIGINT,
  accounts_new_7d           BIGINT,
  accounts_new_30d          BIGINT,
  workspaces_live           BIGINT,
  workspaces_deleted        BIGINT,
  workspaces_new_7d         BIGINT,
  workspaces_new_30d        BIGINT,
  billable_members          BIGINT,
  paid_seats                BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    (SELECT count(*) FROM public.accounts),
    (SELECT count(*) FROM public.accounts WHERE suspended_at IS NOT NULL),
    (SELECT count(*) FROM public.accounts WHERE deletion_requested_at IS NOT NULL),
    (SELECT count(*) FROM public.accounts WHERE created_at >= now() - interval '7 days'),
    (SELECT count(*) FROM public.accounts WHERE created_at >= now() - interval '30 days'),
    (SELECT count(*) FROM public.tenants WHERE deleted_at IS NULL),
    (SELECT count(*) FROM public.tenants WHERE deleted_at IS NOT NULL),
    (SELECT count(*) FROM public.tenants WHERE created_at >= now() - interval '7 days'),
    (SELECT count(*) FROM public.tenants WHERE created_at >= now() - interval '30 days'),
    (SELECT count(*) FROM public.members m JOIN public.tenants t ON t.id = m.tenant_id
      WHERE t.deleted_at IS NULL AND m.deactivation_reason IS DISTINCT FROM 'scim'),
    (SELECT coalesce(sum(seat_quantity), 0)::bigint FROM public.tenants
      WHERE deleted_at IS NULL AND stripe_subscription_id IS NOT NULL AND seat_quantity IS NOT NULL)
$$;

-- Per plan: live workspaces, subscriptions, billable members, paid seats.
CREATE OR REPLACE FUNCTION operator_metrics_plans()
RETURNS TABLE (plan TEXT, workspaces BIGINT, with_subscription BIGINT, billable_members BIGINT, paid_seats BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT t.plan,
         count(*),
         count(*) FILTER (WHERE t.stripe_subscription_id IS NOT NULL),
         coalesce(sum(m.n), 0)::bigint,
         coalesce(sum(t.seat_quantity) FILTER (WHERE t.stripe_subscription_id IS NOT NULL), 0)::bigint
  FROM public.tenants t
  LEFT JOIN LATERAL (
    SELECT count(*) AS n FROM public.members m WHERE m.tenant_id = t.id AND m.deactivation_reason IS DISTINCT FROM 'scim'
  ) m ON true
  WHERE t.deleted_at IS NULL
  GROUP BY t.plan
  ORDER BY t.plan
$$;

-- New accounts and workspaces per UTC day, including later-deleted ones. At most 400 days.
CREATE OR REPLACE FUNCTION operator_metrics_growth(p_from DATE, p_to DATE)
RETURNS TABLE (day DATE, new_accounts BIGINT, new_workspaces BIGINT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 400 THEN
    RAISE EXCEPTION 'operator_metrics_growth: the window must be 0..400 days';
  END IF;
  RETURN QUERY
  SELECT d::date,
         (SELECT count(*) FROM public.accounts a WHERE (a.created_at AT TIME ZONE 'UTC')::date = d::date),
         (SELECT count(*) FROM public.tenants t WHERE (t.created_at AT TIME ZONE 'UTC')::date = d::date)
  FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') AS d
  ORDER BY 1;
END
$$;

-- Operational warnings such as expiring secrets. Short plain text, never workspace content.
CREATE TABLE IF NOT EXISTS operator_console_warnings (
  key         TEXT PRIMARY KEY CHECK (key ~ '^[a-z0-9][a-z0-9._:-]{0,95}$'),
  severity    TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  message     TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 300),
  detail      TEXT CHECK (detail IS NULL OR char_length(detail) <= 1000),
  due_at      TIMESTAMPTZ,                       -- e.g. the expiry time
  raised_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE operator_console_warnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_console_warnings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE operator_console_warnings FROM PUBLIC;
REVOKE ALL ON TABLE operator_console_warnings FROM app;

-- Raise (keeping the first raised_at) and clear. Also granted to `app`, which sees most
-- conditions.
CREATE OR REPLACE FUNCTION operator_warning_raise(p_key TEXT, p_severity TEXT, p_message TEXT, p_detail TEXT, p_due_at TIMESTAMPTZ)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.operator_console_warnings (key, severity, message, detail, due_at)
  VALUES (p_key, p_severity, p_message, p_detail, p_due_at)
  ON CONFLICT (key) DO UPDATE SET severity = EXCLUDED.severity, message = EXCLUDED.message, detail = EXCLUDED.detail,
                                  due_at = EXCLUDED.due_at, updated_at = now()
$$;
CREATE OR REPLACE FUNCTION operator_warning_clear(p_key TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM public.operator_console_warnings WHERE key = p_key
$$;
CREATE OR REPLACE FUNCTION operator_warnings_list()
RETURNS TABLE (key TEXT, severity TEXT, message TEXT, detail TEXT, due_at TIMESTAMPTZ, raised_at TIMESTAMPTZ, updated_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT w.key, w.severity, w.message, w.detail, w.due_at, w.raised_at, w.updated_at FROM public.operator_console_warnings w
  ORDER BY CASE w.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, w.due_at NULLS LAST, w.key
$$;

REVOKE ALL ON FUNCTION operator_metrics_overview() FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_metrics_plans() FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_metrics_growth(DATE, DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_warning_raise(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_warning_clear(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION operator_warnings_list() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operator_metrics_overview() TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_metrics_plans() TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_metrics_growth(DATE, DATE) TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_warnings_list() TO operator_ro;
GRANT EXECUTE ON FUNCTION operator_warning_raise(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO app;
GRANT EXECUTE ON FUNCTION operator_warning_clear(TEXT) TO app;
