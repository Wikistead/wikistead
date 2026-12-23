-- Migration 191: single-file imports and stable failure codes.
-- source_name: uploaded file name, used as a label and type hint, never as a storage path.
-- error_code: shown by the UI; `error` keeps the English detail.
ALTER TABLE imports ADD COLUMN source_name TEXT;
ALTER TABLE imports ADD COLUMN error_code TEXT;
