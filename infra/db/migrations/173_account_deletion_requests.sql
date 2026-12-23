-- Migration 173: hosted account deletion with a thirty-day grace, as in 168. Account rows are
-- deleted once no workspace still holds the person's scheduled membership.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS deletion_due_at TIMESTAMPTZ;

ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_deletion_request_pair;
ALTER TABLE accounts ADD CONSTRAINT accounts_deletion_request_pair
  CHECK ((deletion_requested_at IS NULL) = (deletion_due_at IS NULL));

CREATE INDEX IF NOT EXISTS accounts_deletion_due_idx ON accounts (deletion_due_at) WHERE deletion_due_at IS NOT NULL;

-- The runtime role may set or clear the request and delete the account (dependent rows cascade).
GRANT UPDATE (deletion_requested_at, deletion_due_at) ON TABLE accounts TO app;
GRANT DELETE ON TABLE accounts TO app;

-- Delete the account's security log too. A DELETE with WHERE needs SELECT, which the runtime role
-- does not have, so this is a function that works only once the account row is gone.
CREATE OR REPLACE FUNCTION erase_account_events(p_account UUID)
RETURNS INTEGER
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n INTEGER;
BEGIN
  IF p_account IS NULL THEN
    RAISE EXCEPTION 'erase_account_events: no account' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM public.accounts WHERE id = p_account) THEN
    RAISE EXCEPTION 'erase_account_events: the account still exists' USING ERRCODE = 'object_in_use';
  END IF;
  DELETE FROM public.account_events WHERE account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;

REVOKE ALL ON FUNCTION erase_account_events(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION erase_account_events(UUID) TO app;
