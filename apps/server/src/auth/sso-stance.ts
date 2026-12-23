// The "SSO required" setting. It is enforced only while at least one federated connection is enabled
// and its secret decrypts. Any failure while evaluating it lifts enforcement: an error may reopen
// password sign-in early but must never lock everyone out. The stored setting is kept while lapsed,
// so restoring a connection resumes enforcement.
import { samlEntitled } from './saml-entitlement.js'
import type { TenantDb } from '../db/index.js'
import { loginMethodCeiling } from './login-methods.js'
import { decryptSecret } from './secret-crypto.js'

export interface SsoStance {
  /** the stored intent (tenant_login_prefs.sso_required) */
  selected: boolean
  /** selected and at least one federated connection currently works, the only case where it is enforced */
  biting: boolean
}

// The sign-in path treats a missing table or column (42P01, 42703) as "not required". The admin
// route and CLI read the row strictly instead, so a half-migrated schema is not shown as "off".
export async function ssoRequiredSelected(db: TenantDb): Promise<boolean> {
  const [row] = await db.sql<{ sso_required: boolean }[]>`SELECT sso_required FROM tenant_login_prefs LIMIT 1`.catch((err: unknown) => {
    const code = (err as { code?: string }).code
    if (code === '42P01' || code === '42703') return [] as { sso_required: boolean }[]
    throw err
  })
  return !!row?.sso_required
}

/** How many federated connections currently work (enabled and, for OIDC, the secret decrypts). Also
 *  used as the precondition for turning the setting on, so the two checks agree. */
export async function federatedWayInCount(
  db: TenantDb, tenant: { plan: string }, env?: string | undefined, opts?: { exceptConnectionId?: string },
): Promise<number> {
  const ceiling = loginMethodCeiling(env)
  let federated = 0
  if (ceiling.has('tenant-oidc')) {
    const rows = await db.sql<{ id: string; client_secret_enc: string | null }[]>`
      SELECT id, client_secret_enc FROM tenant_oidc WHERE enabled`
    for (const r of rows) {
      if (opts?.exceptConnectionId === r.id) continue
      try {
        if (r.client_secret_enc != null) decryptSecret(r.client_secret_enc)
        federated++
      } catch {
        // a secret that cannot be decrypted means the connection does not work
      }
    }
  }
  if (ceiling.has('saml') && samlEntitled(tenant)) {
    const [saml] = await db.sql<{ id: string }[]>`SELECT id FROM tenant_saml WHERE enabled LIMIT 1`.catch((err: unknown) => {
      if ((err as { code?: string }).code === '42P01') return [] as { id: string }[]
      throw err
    })
    if (saml && opts?.exceptConnectionId !== saml.id) federated++
  }
  return federated
}

/**
 * Resolve the setting. `exceptConnectionId` lets lockout guards evaluate the state as it would be
 * after disabling that connection.
 */
export async function resolveSsoStance(
  db: TenantDb,
  tenant: { plan: string },
  env?: string | undefined,
  opts?: { exceptConnectionId?: string },
): Promise<SsoStance> {
  let selected = false
  try {
    selected = await ssoRequiredSelected(db)
    if (!selected) return { selected: false, biting: false }
    return { selected, biting: (await federatedWayInCount(db, tenant, env, opts)) > 0 }
  } catch {
    // Evaluation failed: not enforced. The stored value is still reported so the admin UI can show "lapsed".
    return { selected, biting: false }
  }
}

/** Is `memberSub` exempt from the stance? RLS scopes the read to the tenant. */
export async function isSsoExempt(db: TenantDb, memberSub: string): Promise<boolean> {
  const [row] = await db.sql<{ member_sub: string }[]>`
    SELECT member_sub FROM sso_exemptions WHERE member_sub = ${memberSub}`.catch((err: unknown) => {
    if ((err as { code?: string }).code === '42P01') return [] as { member_sub: string }[]
    throw err
  })
  return !!row
}

/**
 * Whether the setting blocks local (password) sign-in for this member, unless they are exempt.
 */
export async function stanceBlocksLocalFor(
  db: TenantDb, tenant: { plan: string }, memberSub: string, env?: string | undefined,
): Promise<boolean> {
  const stance = await resolveSsoStance(db, tenant, env)
  if (!stance.biting) return false
  return !(await isSsoExempt(db, memberSub))
}
