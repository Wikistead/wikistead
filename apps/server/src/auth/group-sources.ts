import type { TenantDb } from '../db/index.js'

// Whether the workspace has any source of groups (a group-trusting OIDC connection, SAML, a live SCIM
// token, or members already carrying groups). The UI hides group controls otherwise. Display only, and it
// does not affect authorization.
export async function groupSourcesConfigured(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ any: boolean }[]>`
    SELECT (
      EXISTS (SELECT 1 FROM tenant_oidc WHERE enabled AND trust_groups)
      OR EXISTS (SELECT 1 FROM tenant_saml WHERE enabled)
      OR EXISTS (SELECT 1 FROM scim_tokens WHERE revoked_at IS NULL)
      OR EXISTS (SELECT 1 FROM members WHERE cardinality(groups) > 0)
    ) AS any`
  return row?.any ?? false
}
