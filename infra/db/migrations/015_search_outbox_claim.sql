-- Claim column for the outbox drain worker, which also picks up the upserts enqueued by the
-- collab server. Instances claim disjoint batches with FOR UPDATE SKIP LOCKED and reclaim rows a
-- crashed worker left behind.
ALTER TABLE search_outbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS search_outbox_claim_idx ON search_outbox (claimed_at, created_at);
GRANT UPDATE ON TABLE search_outbox TO app;
