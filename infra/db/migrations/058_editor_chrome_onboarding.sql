-- Which editor controls a member shows, and whether first-run onboarding is done.
-- editor_chrome: {"vimToggleVisible": bool, "modesVisible": {"live": bool, "source": bool,
-- "reading": bool, "wysiwyg": bool}}; NULL shows everything.
-- A NULL onboarding_completed_at starts the onboarding flow.
ALTER TABLE members ADD COLUMN editor_chrome JSONB;
ALTER TABLE members ADD COLUMN onboarding_completed_at TIMESTAMPTZ;

-- Existing members are marked done so they are not shown the flow.
UPDATE members SET onboarding_completed_at = now();
