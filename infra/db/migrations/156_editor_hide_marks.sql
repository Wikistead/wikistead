-- Migration 156: display modes narrow to Live and Source. WYSIWYG becomes `editor_hide_marks`,
-- which hides Markdown marks in Live. Members who started in WYSIWYG start in Live with marks
-- hidden. Clients migrate localStorage values themselves.
ALTER TABLE members ADD COLUMN IF NOT EXISTS editor_hide_marks BOOLEAN NOT NULL DEFAULT false;

UPDATE members SET editor_hide_marks = true, editor_display_mode = 'live' WHERE editor_display_mode = 'wysiwyg';
