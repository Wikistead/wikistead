import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient, ClientBatchCheckSingleResponse } from '@openfga/sdk'
import { fgaModelId, isTenantAdmin } from '@wikistead/authz'
import { auditLedgerRegistered } from '../audit/sink.js'
import { analyticsRegistered } from '../analytics/sink.js'
import { scimRegistered } from '../scim-sink.js'
import { memberIdentitiesRegistered } from '../member-identities-sink.js'
import { billingRegistered } from '../billing-sink.js'

// Admin console tabs and the tenant relation that opens each. Some relations (e.g.
// `manage_connections`) can be granted without admin, so the client asks the server which tabs to show
// instead of checking `isAdmin`. Every such relation includes `or admin` in the FGA model.
export const ADMIN_SURFACES: Readonly<Record<string, string>> = {
  members: 'admin',
  spaces: 'admin',
  branding: 'admin',
  auth: 'manage_connections', // sign-in methods
  api: 'admin',
  webhooks: 'admin',
  audit: 'view_audit',
  analytics: 'admin',
  roles: 'manage_roles',
  // Web publishing, public spaces and the embed allowlist (`/admin/embeds` redirects here).
  public: 'admin',
  moderation: 'admin',
  // Mutually exclusive: `usage` while billing is unregistered, `billing` once it is.
  usage: 'manage_billing',
  billing: 'manage_billing',
  orphans: 'admin',
  // Directory token for an IdP, shown only once SCIM is registered.
  scim: 'admin',
  // Custom domains. Gated by entitlement alone, with no module involved. The tab shows an upgrade notice when missing.
  domains: 'admin',
  // Workspace removal.
  workspace: 'admin',
  // AI provider settings and the tenant AI toggle.
  ai: 'admin',
  // Page history retention.
  retention: 'admin',
  extensions: 'admin',
}

// Surfaces `userId` may enter, in registry order. One batchCheck over the distinct relations.
export async function readableAdminSurfaces(fga: OpenFgaClient, userId: string, tenantId: string): Promise<string[]> {
  const relations = [...new Set(Object.values(ADMIN_SURFACES))]
  const object = `tenant:${tenantId}`
  // Pass the model id explicitly: the SDK applies it to check() but not to batchCheck(), which would
  // otherwise use the store's latest model.
  const { result } = await fga.batchCheck(
    { checks: relations.map((relation, i) => ({ user: `user:${userId}`, relation, object, correlationId: String(i) })) },
    { authorizationModelId: fgaModelId() },
  )
  // An errored check counts as closed. The routes enforce access themselves.
  const open = new Set(
    result
      .filter((r: ClientBatchCheckSingleResponse) => !r.error && r.allowed)
      .map((r: ClientBatchCheckSingleResponse) => relations[Number(r.correlationId)])
      .filter((relation): relation is string => relation !== undefined),
  )
  // Hide the surfaces whose optional routes are not registered.
  const composed = ([k]: [string, string]) =>
    (k !== 'audit' || auditLedgerRegistered()) && (k !== 'analytics' || analyticsRegistered()) &&
    (k !== 'scim' || scimRegistered()) &&
    (k !== 'usage' || !billingRegistered()) && (k !== 'billing' || billingRegistered())
  return Object.entries(ADMIN_SURFACES).filter(composed)
    .filter(([, relation]) => open.has(relation))
    .map(([surface]) => surface)
}

export async function adminSurfacesPlugin(app: FastifyInstance) {
  // Not admin-gated: it only reports the caller's own access, which non-admin relation holders need.
  app.get('/admin/surfaces', async (req) => ({
    surfaces: await readableAdminSurfaces(app.fga, req.user.sub, req.tenant.id),
    // A section of the member row with no tab of its own, so it is not in ADMIN_SURFACES.
    memberIdentitiesEnabled: memberIdentitiesRegistered() && await isTenantAdmin(app.fga, req.user.sub, req.tenant.id),
  }))
}
