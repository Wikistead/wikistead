-- Keeps the last 200 revisions per page, separately from time-based history retention, so
-- storage cannot grow without bound. A trigger covers every insert path. It runs as the inserting
-- role (SECURITY INVOKER), so RLS limits the delete to the current tenant.

CREATE OR REPLACE FUNCTION prune_revisions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM revisions
   WHERE page_id = NEW.page_id
     AND id NOT IN (
       SELECT id FROM revisions
        WHERE page_id = NEW.page_id
        ORDER BY created_at DESC, id DESC
        LIMIT 200
     );
  RETURN NULL; -- AFTER trigger: return value is ignored
END;
$$;

DROP TRIGGER IF EXISTS revisions_prune ON revisions;
CREATE TRIGGER revisions_prune
  AFTER INSERT ON revisions
  FOR EACH ROW
  EXECUTE FUNCTION prune_revisions();
