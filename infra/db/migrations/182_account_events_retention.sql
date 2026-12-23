-- Keep the account security log for one year. `app` cannot read or delete it, so pruning is a
-- function with a fixed retention window. Batched, with SKIP LOCKED so concurrent callers are
-- safe.
CREATE OR REPLACE FUNCTION prune_account_events(p_batch INTEGER DEFAULT 5000)
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n INTEGER;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 100000 THEN
    RAISE EXCEPTION 'prune_account_events: batch out of range' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM public.account_events
   WHERE id IN (
     SELECT id FROM public.account_events
      WHERE at < now() - interval '365 days'
      ORDER BY at
      LIMIT p_batch
      FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

REVOKE ALL ON FUNCTION prune_account_events(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION prune_account_events(INTEGER) TO app;
