-- Settle some webhook dispositions before the destructive write. For page.deleted,
-- page.made_private and share_link.revoked the act itself destroys what the drain would check, so
-- the event could never be delivered. A row with a settled value is not re-checked at delivery.
-- A not-ready result is stored as 'suppress', since the page will not become visible again.
ALTER TABLE webhook_outbox ADD COLUMN IF NOT EXISTS settled_disposition TEXT
  CHECK (settled_disposition IN ('deliver', 'suppress'));
