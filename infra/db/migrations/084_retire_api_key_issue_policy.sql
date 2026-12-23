-- Key issuance moves to the api_key_issue FGA relation, so specific people can be allowed.
-- On an existing deployment run infra/openfga/migrate-api-key-issue.ts first: it turns this column
-- into tuples before the drop.
ALTER TABLE tenant_settings DROP COLUMN IF EXISTS api_key_issue_policy;
