-- Page analytics tables (optional; empty unless an analytics module records views).
-- analytics_outbox is a collection queue without RLS. page_view_roster records which member viewed
-- a page per day (personal data), and page_view_daily holds counts per viewer class. Both have RLS,
-- and the drain sets app.tenant_id to write them.

CREATE TABLE IF NOT EXISTS analytics_outbox (
  id           TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id    TEXT NOT NULL,
  page_id      TEXT NOT NULL,
  day          DATE NOT NULL,
  viewer_class TEXT NOT NULL CHECK (viewer_class IN ('member', 'guest', 'anon')),
  member_sub   TEXT,          -- member sub; NULL for guest and anon
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at   TIMESTAMPTZ,   -- lease claim
  -- Only member views are named; guest and anonymous views store no identifier.
  CHECK ((viewer_class = 'member') = (member_sub IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS analytics_outbox_due ON analytics_outbox (created_at) WHERE claimed_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE analytics_outbox TO app;

CREATE TABLE IF NOT EXISTS page_view_roster (
  tenant_id  TEXT NOT NULL,
  page_id    TEXT NOT NULL,
  member_sub TEXT NOT NULL,
  day        DATE NOT NULL,
  first_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, page_id, member_sub, day)
);
ALTER TABLE page_view_roster ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_view_roster FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_view_roster
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE page_view_roster TO app;

CREATE TABLE IF NOT EXISTS page_view_daily (
  tenant_id    TEXT NOT NULL,
  page_id      TEXT NOT NULL,
  day          DATE NOT NULL,
  viewer_class TEXT NOT NULL CHECK (viewer_class IN ('member', 'guest', 'anon')),
  views        BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, page_id, day, viewer_class)
);
ALTER TABLE page_view_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE page_view_daily FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON page_view_daily
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE page_view_daily TO app;
