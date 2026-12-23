-- A space can only tighten the tenant abuse filter: banned words are unioned and the stricter
-- shrink ratio applies.
ALTER TABLE space_settings ADD COLUMN IF NOT EXISTS abuse_shrink_ratio REAL; -- NULL = inherit tenant setting
ALTER TABLE space_settings ADD COLUMN IF NOT EXISTS abuse_banned_words TEXT[]; -- NULL = no space additions
