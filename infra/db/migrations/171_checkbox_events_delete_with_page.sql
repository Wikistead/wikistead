-- Migration 171: page deletion removes checkbox events explicitly, because namespace schemas have
-- no foreign keys. That needs DELETE in the shared schema too. Rows are still never rewritten
-- beyond the column granted in 167.
GRANT DELETE ON TABLE checkbox_events TO app;
