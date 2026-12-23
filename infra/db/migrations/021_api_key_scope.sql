-- scope restricts a key below its owner's authority: 'read' allows GET/HEAD only, 'write' or NULL
-- is the owner's full authority. api_key_max_scope caps what keys may be issued with.
ALTER TABLE api_keys ADD COLUMN scope TEXT;
ALTER TABLE tenant_settings ADD COLUMN api_key_max_scope TEXT;
