-- Personal preferences, written only by the member for their own row.
-- display_name_override is separate so the login upsert cannot overwrite it; NULL uses the OIDC
-- name. avatar_image_key points to object storage. editor_keymap is 'default' or 'vim'.
ALTER TABLE members ADD COLUMN display_name_override TEXT;
ALTER TABLE members ADD COLUMN avatar_image_key TEXT;
ALTER TABLE members ADD COLUMN avatar_image_content_type TEXT;
ALTER TABLE members ADD COLUMN editor_keymap TEXT;
