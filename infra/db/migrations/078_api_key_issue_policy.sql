-- Who may issue API keys, enforced by the server at POST /api-keys. NULL = 'members'.
ALTER TABLE tenant_settings ADD COLUMN api_key_issue_policy TEXT;
