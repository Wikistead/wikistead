-- Uploaded space icon, which takes precedence over the glyph. The type is sniffed from magic
-- bytes. SVG is excluded because the icon is a public asset and SVG can carry script.
-- The storage object is deleted by the application.
ALTER TABLE space_settings ADD COLUMN icon_image_key TEXT;
ALTER TABLE space_settings ADD COLUMN icon_image_content_type TEXT;
