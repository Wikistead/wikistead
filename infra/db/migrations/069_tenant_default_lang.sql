-- Used only to name personal spaces at first login ('en' or 'ja', NULL = 'en'). It is not a
-- UI locale default.
ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS default_lang TEXT; -- 'en' | 'ja'; NULL = 'en'
