-- Per-member pinned spaces and pages. Ids are TEXT to match the text tenant setting in RLS.
-- RLS isolates tenants only: every query must also filter on member_sub. Display rechecks FGA view
-- and joins the live row so a stale pin does not reveal a title.

CREATE TABLE member_pins (
  id            TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_sub    TEXT NOT NULL, -- raw OIDC sub
  resource_type TEXT NOT NULL CHECK (resource_type IN ('space', 'page')),
  resource_id   TEXT NOT NULL,
  position      INT  NOT NULL DEFAULT 0, -- order within (member, resource_type)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, member_sub, resource_type, resource_id)
);

CREATE INDEX member_pins_member_idx ON member_pins (tenant_id, member_sub, resource_type, position);

ALTER TABLE member_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_pins FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON member_pins
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE member_pins TO app;
