-- Retire the tenant default role. The every-member toggles for `createSpaces` and `issueApiKeys`
-- already express the same thing.
--
-- Assignments the evaluator created (`origin='default'`) become manual ones, so nobody loses a
-- capability. infra/openfga/migrate-default-role-toggles.ts writes the role's capabilities as
-- every-member tuples. `tenant_settings.default_role_id` is removed in a later migration.
UPDATE role_assignments SET origin = 'manual'
WHERE resource_type = 'tenant' AND origin = 'default';
