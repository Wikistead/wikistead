-- Migration 124: import jobs. Large imports return 202, and this row is both the queue entry and
-- the progress report.
-- No RLS, like the other drained queues: the drain claims across tenants. Read paths must filter
-- on tenant_id themselves and re-check `edit` on the space. Rows hold no page content.
CREATE TABLE imports (
  id             TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid()::text,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  space_id       TEXT NOT NULL,
  executor_sub   TEXT NOT NULL, -- the job creates pages as this member
  parent_page_id TEXT,
  publish        BOOLEAN NOT NULL DEFAULT FALSE,
  archive_key    TEXT,          -- staged archive, deleted when the job settles
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  nodes_total    INTEGER NOT NULL DEFAULT 0,
  nodes_done     INTEGER NOT NULL DEFAULT 0,
  report         JSONB,
  error          TEXT,
  claimed_at     TIMESTAMPTZ,   -- outbox lease (db/outbox-lease.ts)
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One active import per space. A unique index, so concurrent uploads cannot both start.
CREATE UNIQUE INDEX imports_one_active_per_space ON imports (tenant_id, space_id)
  WHERE status IN ('queued', 'running');
-- Claim order (FIFO) and the per-space status list.
CREATE INDEX imports_claim_idx ON imports (created_at) WHERE status = 'queued';
CREATE INDEX imports_space_idx ON imports (tenant_id, space_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE imports TO app;
