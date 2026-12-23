-- The acquisition funnel: two counts per day, deliberately nothing that identifies a tenant,
-- person, link or page, and no correlation between the counts. Guests must not be tracked
-- individually.
-- No RLS: operator data. Empty unless a recorder is registered (funnel/sink.ts).
CREATE TABLE IF NOT EXISTS funnel_daily (
  day                DATE   PRIMARY KEY,
  link_visits        BIGINT NOT NULL DEFAULT 0,  -- a guest token was minted through a share link
  workspaces_created BIGINT NOT NULL DEFAULT 0   -- POST /signup/tenants succeeded
);

GRANT SELECT, INSERT, UPDATE ON TABLE funnel_daily TO app;
