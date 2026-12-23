-- inline_kind is sniffed from magic bytes at confirm time, never taken from the client's
-- content_type. Only PDF and images render inline, so active content cannot run in a frame
-- (stored XSS). Existing rows default to 'none', a download card.

ALTER TABLE attachments ADD COLUMN inline_kind TEXT NOT NULL DEFAULT 'none'
  CHECK (inline_kind IN ('pdf', 'image', 'none'));
