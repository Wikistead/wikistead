// Break-glass: disable a tenant's own OIDC when its IdP has broken after enabling,
// locking every member out of login.
//
//   pnpm tenant:oidc-disable <tenantSlug> [--by=<operator>]
//
// Operator-only: there is no HTTP route, since that would be an unauthenticated backdoor. Uses
// DATABASE_ADMIN_URL, only sets tenant_oidc.enabled = false (the config is kept for re-enabling),
// records the act, and is idempotent. Login falls back to the platform IdP or no OIDC; no access
// is granted.
import os from 'node:os'
import postgres from 'postgres'
import { emit } from '@wikistead/events'
import { appendOperatorEntry } from '../audit/operator-ledger.js'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

export interface OidcDisableResult {
  tenantId: string
  slug: string
  hadConfig: boolean // a tenant_oidc row existed
  changed: boolean   // it was enabled and we disabled it (false = idempotent no-op)
}

// `sql` must be an admin-role connection. Throws `tenant_not_found` for an unknown slug. Records
// only actual changes, so re-runs add nothing to the audit trail.
export async function disableTenantOidc(
  sql: postgres.Sql,
  args: { slug: string; operator: string },
): Promise<OidcDisableResult> {
  const [tenant] = await sql<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${args.slug}`
  if (!tenant) {
    throw Object.assign(new Error(`no tenant with slug "${args.slug}"`), { code: 'tenant_not_found' })
  }
  // Reads the first connection, while the update below disables all of the tenant's OIDC connections.
  // TODO: a --connection flag to target one.
  const [oidc] = await sql<{ enabled: boolean }[]>`
    SELECT enabled FROM tenant_oidc WHERE tenant_id = ${tenant.id} ORDER BY sort, id LIMIT 1
  `
  const hadConfig = oidc != null
  if (!oidc || oidc.enabled === false) {
    return { tenantId: tenant.id, slug: args.slug, hadConfig, changed: false }
  }
  const at = new Date().toISOString()
  // The disable and the operator-ledger entry share one transaction, so the change is never
  // unrecorded. The ledger stores no config or secret.
  await sql.begin(async (tx) => {
    await tx`UPDATE tenant_oidc SET enabled = false, updated_at = now() WHERE tenant_id = ${tenant.id}`
    await appendOperatorEntry(tx, {
      actor: `operator:${args.operator}`,
      action: 'tenant.oidc_recovered',
      target: `tenant:${tenant.id}`,
      at,
    })
  })
  // For real-time alerting. The ledger above is the durable record.
  emit({ type: 'tenant.oidc_recovered', tenantId: tenant.id, operator: args.operator })
  console.log(
    `[break-glass] tenant.oidc_recovered tenant=${tenant.id} slug=${args.slug} ` +
      `operator=${args.operator} at=${at}`,
  )
  return { tenantId: tenant.id, slug: args.slug, hadConfig, changed: true }
}

// CLI entry: run only when invoked directly (not when imported by a test).
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:oidc-disable') // before anything the run can fail on
  const slug = process.argv[2]
  if (!slug || slug.startsWith('--')) {
    console.error('usage: pnpm tenant:oidc-disable <tenantSlug> [--by=<operator>]')
    process.exit(2)
  }
  const byArg = process.argv.find((a) => a.startsWith('--by='))?.slice('--by='.length)
  const operator = byArg || process.env.WIKISTEAD_OPERATOR || os.userInfo().username || 'unknown'
  const adminPool = postgres(requireAdminUrl('oidc-disable'))
  try {
    const r = await disableTenantOidc(adminPool, { slug, operator })
    if (r.changed) {
      console.log(`tenant:oidc-disable: disabled tenant OIDC for "${slug}" — platform/none login restored.`)
    } else if (!r.hadConfig) {
      console.log(`tenant:oidc-disable: "${slug}" has no tenant OIDC config; nothing to do.`)
    } else {
      console.log(`tenant:oidc-disable: "${slug}" tenant OIDC already disabled; nothing to do (idempotent).`)
    }
  } catch (err) {
    // error-capture: handled-by operator CLI: printed to the operator running it, non-zero exit
    console.error(`tenant:oidc-disable: ${(err as Error).message}`)
    process.exit(1)
  } finally {
    await adminPool.end()
  }
}
