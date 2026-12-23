// The members and tenants the seed creates. In a seeded tenant, any other member row was created by
// a test, so `prune-test-tenants.ts` can remove it without a list of test sub prefixes.
export const SEEDED_MEMBERS = [
  { tenantId: 'tenant_dev', sub: 'dev-user' },
  { tenantId: 'tenant_acme', sub: 'acme-admin' },
] as const

/** The tenants a prune keeps: the ones the seed owns. */
export const SEEDED_TENANTS = [...new Set(SEEDED_MEMBERS.map((m) => m.tenantId))]
