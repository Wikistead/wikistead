-- Migration 220: the workspace invite link.
--
-- A reusable link that lets anyone who signs in through it join as a member. A workspace has at most
-- one active link; regenerating marks the old row 'replaced' and inserts a new one, so each link keeps
-- its own history of joins.
--
-- The token is a bearer secret, looked up by SHA-256 (`token_hash`). `token_enc` is the token encrypted
-- with the server's at-rest key so an administrator can copy the link again without the database alone
-- being enough to use it.
CREATE TABLE invite_links (
  id                       TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id                TEXT NOT NULL REFERENCES tenants(id),
  token_hash               TEXT NOT NULL,
  token_enc                TEXT NOT NULL,
  status                   TEXT NOT NULL DEFAULT 'active',     -- 'active' | 'disabled' | 'replaced'
  created_by               TEXT NOT NULL,                      -- sub of the admin who created it
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at               TIMESTAMPTZ,                        -- NULL = no expiry
  max_uses                 INTEGER,                            -- NULL = no limit
  use_count                INTEGER NOT NULL DEFAULT 0,         -- joins that created a member
  allowed_domains          TEXT[] NOT NULL DEFAULT '{}',       -- empty = any verified address
  ended_at                 TIMESTAMPTZ,                        -- when it was disabled or replaced
  ended_by                 TEXT,
  seat_refusals            INTEGER NOT NULL DEFAULT 0,         -- joins refused for want of a free seat
  last_seat_refusal_at     TIMESTAMPTZ,
  -- When on, a verified joiner becomes a pending request in invite_link_requests instead of a member.
  require_approval         BOOLEAN NOT NULL DEFAULT false,
  last_request_mail_at     TIMESTAMPTZ,                        -- the "a join request is waiting" mail, at most daily per link
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  UNIQUE (token_hash),
  CONSTRAINT invite_links_status_chk CHECK (status IN ('active', 'disabled', 'replaced')),
  CONSTRAINT invite_links_max_uses_chk CHECK (max_uses IS NULL OR max_uses > 0),
  CONSTRAINT invite_links_use_count_chk CHECK (use_count >= 0)
);

-- At most one live link per workspace: a concurrent second "create" fails instead of leaving two.
CREATE UNIQUE INDEX invite_links_one_active_idx ON invite_links (tenant_id) WHERE status = 'active';

ALTER TABLE invite_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE invite_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invite_links
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE invite_links TO app;

-- Who joined through which link, so an administrator can audit a leaked link.
CREATE TABLE invite_link_joins (
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  link_id     TEXT NOT NULL,
  sub         TEXT NOT NULL,
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, link_id, sub),
  FOREIGN KEY (tenant_id, link_id) REFERENCES invite_links (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE invite_link_joins ENABLE ROW LEVEL SECURITY;
ALTER TABLE invite_link_joins FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invite_link_joins
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE invite_link_joins TO app;

-- Join requests through a link that requires approval. A pending requester has no seat, tuple or
-- session. Approval goes through enrolUnderSeatCap like a direct join and never buys a seat. Requests
-- expire after 30 days. `password_hash` is used only for password sign-up, where the account cannot be
-- created before approval, and is cleared once the request is decided or expires.
CREATE TABLE invite_link_requests (
  id               TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id),
  link_id          TEXT NOT NULL,
  sub              TEXT NOT NULL,                       -- the identity that asked (IdP subject, or the sub minted for password sign-up)
  email            TEXT NOT NULL,                       -- the verified address the request was made with
  name             TEXT,
  identity_source  TEXT NOT NULL,                       -- 'oidc' | 'local'
  password_hash    TEXT,                                -- password sign-up only; NULL once decided or expired
  status           TEXT NOT NULL DEFAULT 'pending',     -- 'pending' | 'approved' | 'denied' | 'expired'
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at       TIMESTAMPTZ NOT NULL,
  decided_at       TIMESTAMPTZ,
  decided_by       TEXT,
  last_refusal     TEXT,                                -- why the last approval attempt could not seat them ('seat_limit')
  last_refusal_at  TIMESTAMPTZ,
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, link_id) REFERENCES invite_links (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT invite_link_requests_status_chk CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  CONSTRAINT invite_link_requests_source_chk CHECK (identity_source IN ('oidc', 'local'))
);

-- At most one pending request per person.
CREATE UNIQUE INDEX invite_link_requests_one_pending_sub_idx ON invite_link_requests (tenant_id, sub) WHERE status = 'pending';
CREATE UNIQUE INDEX invite_link_requests_one_pending_email_idx ON invite_link_requests (tenant_id, lower(email)) WHERE status = 'pending';

ALTER TABLE invite_link_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE invite_link_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invite_link_requests
  USING (tenant_id = current_setting('app.tenant_id', TRUE));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE invite_link_requests TO app;

-- A denial is mailed to the requester's verified address; they are not a member, so the row carries
-- its own recipient. The outbox sweep drops such rows after a day.
ALTER TABLE email_outbox DROP CONSTRAINT IF EXISTS email_outbox_to_address_class_check;
ALTER TABLE email_outbox ADD CONSTRAINT email_outbox_to_address_class_check
  CHECK (to_address IS NULL OR class IN ('email_changed', 'invite_link_request_denied'));
