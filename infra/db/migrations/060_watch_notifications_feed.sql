-- Watches, notifications and the activity feed. RLS isolates tenants only: every query must also
-- filter on member_sub, and reads recheck FGA view and join the live row.

-- Per-member subscriptions to a page or a space.
CREATE TABLE watches (
  id            TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_sub    TEXT NOT NULL, -- raw OIDC sub
  resource_type TEXT NOT NULL CHECK (resource_type IN ('page', 'space')),
  resource_id   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, member_sub, resource_type, resource_id)
);
CREATE INDEX watches_member_idx ON watches (tenant_id, member_sub);
-- Fan-out: who watches this resource.
CREATE INDEX watches_resource_idx ON watches (tenant_id, resource_type, resource_id);

ALTER TABLE watches ENABLE ROW LEVEL SECURITY;
ALTER TABLE watches FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON watches
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE watches TO app;

-- Events hold ids, type and actor, never titles or content, so a stale event cannot reveal a
-- renamed or deleted title. Old events are garbage-collected.
CREATE TABLE feed_events (
  id         TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  page_id    TEXT,          -- most specific resource, checked for view when set
  space_id   TEXT,          -- list filtering only, never authorizes a page event
  actor      TEXT NOT NULL, -- user:<sub> | guest:<shareLinkId> | anon:<hash>
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX feed_events_recent_idx ON feed_events (tenant_id, created_at DESC, id DESC);
CREATE INDEX feed_events_space_recent_idx ON feed_events (tenant_id, space_id, created_at DESC, id DESC);

ALTER TABLE feed_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE feed_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON feed_events
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE feed_events TO app;

-- Per-member inbox. The cascade on event_id lets event cleanup remove notifications.
CREATE TABLE notifications (
  id         TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_sub TEXT NOT NULL,
  event_id   TEXT NOT NULL REFERENCES feed_events(id) ON DELETE CASCADE,
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_member_idx ON notifications (tenant_id, member_sub, created_at DESC, id DESC);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON notifications
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE notifications TO app;
