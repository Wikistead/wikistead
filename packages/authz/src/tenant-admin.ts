import type { OpenFgaClient } from '@openfga/sdk'

// Tenant-level permission checks, shared by every admin route. `tenant` is not a ResourceRef type,
// so these are raw relation checks and do not go through the authz hooks.

// Is `userId` a member of `tenantId`? Asked in FGA, not the `members` table, so that
// group-derived membership (`member: [user, group#member]`) counts.
export async function isTenantMember(fga: OpenFgaClient, userId: string, tenantId: string): Promise<boolean> {
  const { allowed } = await fga.check({ user: `user:${userId}`, relation: 'member', object: `tenant:${tenantId}` })
  return !!allowed
}

// True iff `userId` is an admin of `tenantId`.
export async function isTenantAdmin(fga: OpenFgaClient, userId: string, tenantId: string): Promise<boolean> {
  const { allowed } = await fga.check({ user: `user:${userId}`, relation: 'admin', object: `tenant:${tenantId}` })
  return !!allowed
}

// Throws a 403 for non-admins.
export async function requireTenantAdmin(fga: OpenFgaClient, userId: string, tenantId: string): Promise<void> {
  if (!(await isTenantAdmin(fga, userId, tenantId))) throw Object.assign(new Error('admin only'), { statusCode: 403, code: 'admin_required' })
}

// Throws a 404 for non-admins, where a 403 would reveal that the resource exists.
export async function requireTenantAdminOr404(fga: OpenFgaClient, userId: string, tenantId: string): Promise<void> {
  if (!(await isTenantAdmin(fga, userId, tenantId))) throw Object.assign(new Error('not found'), { statusCode: 404 })
}

// May `userId` create shared spaces? The `space_creator` relation already covers the default,
// custom roles and admins.
export async function isSpaceCreator(fga: OpenFgaClient, userId: string, tenantId: string): Promise<boolean> {
  const { allowed } = await fga.check({ user: `user:${userId}`, relation: 'space_creator', object: `tenant:${tenantId}` })
  return !!allowed
}

// May `userId` create API keys? Admins pass via the relation's `or admin`. Not entitlement-gated:
// the plan limits defining custom roles, so existing grants keep working after a downgrade.
export async function isApiKeyIssuer(fga: OpenFgaClient, userId: string, tenantId: string): Promise<boolean> {
  const { allowed } = await fga.check({ user: `user:${userId}`, relation: 'api_key_issue', object: `tenant:${tenantId}` })
  return !!allowed
}

// May `userId` manage sign-in methods? Admins pass, and the verb lets this be delegated to non-admins.
export async function isConnectionManager(fga: OpenFgaClient, userId: string, tenantId: string): Promise<boolean> {
  const { allowed } = await fga.check({ user: `user:${userId}`, relation: 'manage_connections', object: `tenant:${tenantId}` })
  return !!allowed
}

export async function requireConnectionManager(fga: OpenFgaClient, userId: string, tenantId: string): Promise<void> {
  if (!(await isConnectionManager(fga, userId, tenantId))) throw Object.assign(new Error('admin only'), { statusCode: 403, code: 'admin_required' })
}

// Other delegable tenant verbs. Each relation includes `or admin`.
const tenantVerb = (relation: string) => async (fga: OpenFgaClient, userId: string, tenantId: string): Promise<boolean> =>
  !!(await fga.check({ user: `user:${userId}`, relation, object: `tenant:${tenantId}` })).allowed

export const isRoleManager = tenantVerb('manage_roles')
export const isAuditReader = tenantVerb('view_audit')
// Billing (plan, seats, payment method, invoices, usage) is its own verb, separate from the settings tier.
export const isBillingManager = tenantVerb('manage_billing')

const requireVerb = (can: (fga: OpenFgaClient, u: string, t: string) => Promise<boolean>) =>
  async (fga: OpenFgaClient, userId: string, tenantId: string): Promise<void> => {
    if (!(await can(fga, userId, tenantId))) throw Object.assign(new Error('admin only'), { statusCode: 403, code: 'admin_required' })
  }

export const requireRoleManager = requireVerb(isRoleManager)
export const requireAuditReader = requireVerb(isAuditReader)
export const requireBillingManager = requireVerb(isBillingManager)
