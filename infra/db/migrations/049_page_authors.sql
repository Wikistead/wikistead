-- Identity sub of the page creator and of the last publisher. created_by never changes.
-- updated_by changes only on publish, not on draft edits or renames. NULL on older rows.
ALTER TABLE pages ADD COLUMN created_by TEXT;
ALTER TABLE pages ADD COLUMN updated_by TEXT;
