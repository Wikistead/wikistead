-- Migration 216: members.ui_locale.
--
-- The language the app last displayed for this member, as reported by the app. Used for mail only when
-- neither `members.locale` nor `tenant_settings.default_lang` is set. Kept separate from `locale` so that
-- "follow the workspace default" (locale IS NULL) stays distinguishable from an explicit choice.
ALTER TABLE members ADD COLUMN IF NOT EXISTS ui_locale TEXT;
