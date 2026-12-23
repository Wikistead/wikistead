// Break-glass first admin:
//
//   pnpm tenant:local-admin <tenantSlug> <email> [--create] [--plan=free] [--by=<operator>]
//
// Issues a password invite rather than creating a user with a given sub, because real login subs carry a
// connection prefix an operator cannot predict. Uses admin DB credentials and has no HTTP
// route. It may step over the tenant's SSO-only stance, says so in its output and records it in
// the operator ledger, but never changes the stance itself.
import os from 'node:os'
import postgres from 'postgres'
import { appendOperatorEntry } from '../audit/operator-ledger.js'
import { resolveSsoStance } from '../auth/sso-stance.js'
import { createInvite } from '../auth/invites.js'
import { acquireTenantDb } from '../db/index.js'
import { isValidSlug } from '../auth/provisioning.js'
import { readTenantUrlTemplate } from '../auth/tenant-url-template.js'
import { singleTenantSlug } from '../tenancy-mode.js'
import { singleTenantStep } from '../email/base-url.js'
import { registerCustomDomainByOperator } from '../routes/custom-domains.js'
import type { Tenant } from '@wikistead/types'
import { requireAdminUrl } from '../db/admin-url.js'
import { bootErrorTracking } from '@wikistead/hooks'

export interface LocalAdminResult {
  tenantId: string
  slug: string
  created: boolean
  /** the tenant asked for SSO only, and this recovery went past it */
  steppedOverStance: boolean
  /** local sign-in had to be switched on for the invite to be issuable at all */
  enabledLocalLogin: boolean
  inviteUrl: string
  expiresAt: Date
  /** Set when `--domain` registered a custom domain in this run */
  registeredDomain?: string
}

/** The whole act, in one place, so the CLI wrapper is only argument parsing and printing. */
export async function createLocalAdmin(
  sql: postgres.Sql,
  args: { slug: string; email: string; create?: boolean; plan?: string; by?: string; origin?: string; domain?: string },
): Promise<LocalAdminResult> {
  if (!args.email.includes('@')) throw new Error(`"${args.email}" is not an email address — it becomes the sign-in name`)

  let [tenant] = await sql<{ id: string; slug: string; plan: string }[]>`
    SELECT id, slug, plan FROM tenants WHERE slug = ${args.slug}`
  let created = false
  if (!tenant) {
    // The slug rule applies only when creating a tenant. Recovery must work for existing reserved
    // slugs such as the self-host guide's `dev` tenant.
    if (!isValidSlug(args.slug)) throw new Error(`"${args.slug}" is not a usable tenant slug`)
    if (!args.create) {
      throw new Error(`no tenant "${args.slug}" — pass --create to make one, or check the slug`)
    }
  }

  // Resolve the address before the first write so a deployment with no address fails without
  // changing anything. It comes after the slug checks so a mistyped slug is reported as such.
  const origin = args.origin ?? renderTenantOrigin(args.slug)

  if (!tenant) {
    const [row] = await sql<{ id: string; slug: string; plan: string }[]>`
      INSERT INTO tenants (slug, plan) VALUES (${args.slug}, ${args.plan ?? 'free'})
      RETURNING id, slug, plan`
    tenant = row!
    created = true
  }

  const asTenant = { id: tenant.id, slug: tenant.slug, plan: tenant.plan, isolation: 'logical', seatQuantity: null } as Tenant
  const db = await acquireTenantDb(asTenant)
  try {
    // Read the stance before changing anything, for the output and the ledger.
    const stance = await resolveSsoStance(db, { plan: tenant.plan })

    // createInvite refuses a local invite while password sign-in is off, so enable it first. Only
    // report enabling it when it was actually off.
    const [prefs] = await db.sql<{ local_login_enabled: boolean }[]>`
      SELECT local_login_enabled FROM tenant_login_prefs LIMIT 1`
    const enabledLocalLogin = prefs?.local_login_enabled !== true
    if (enabledLocalLogin) {
      await db.sql`
        INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${tenant.id}, true)
        ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = true`
    }

    const invite = await createInvite(db, {
      // This CLI does not register the seat-limit resolver, so there is no seat warning to compute.
      tenantId: tenant.id, plan: tenant.plan, seatQuantity: null,
      // Same shape as the ledger actor (`invites.invited_by` has no FK).
      invitedBy: `operator:${args.by ?? os.userInfo().username}`,
      email: args.email, role: 'admin', kind: 'local',
      operatorOverride: true,
    })

    // Runs in its own transaction, resolved by tenant id: `asTenant.isolation` above is a literal.
    let registeredDomain: string | undefined
    if (args.domain) {
      registeredDomain = (await registerCustomDomainByOperator(tenant.id, args.domain)).domain
    }

    await sql.begin(async (tx) => {
      await appendOperatorEntry(tx, {
        actor: `operator:${args.by ?? os.userInfo().username}`,
        action: created ? 'tenant.local_admin_created' : 'tenant.local_admin_recovered',
        target: `tenant:${tenant!.id}`,
        at: new Date().toISOString(),
      })
      // Overriding the SSO stance is recorded as its own entry.
      if (stance.biting) {
        await appendOperatorEntry(tx, {
          actor: `operator:${args.by ?? os.userInfo().username}`,
          action: 'tenant.sso_stance_overridden',
          target: `tenant:${tenant!.id}`,
          at: new Date().toISOString(),
        })
      }
      // Registering a hostname without an ownership challenge is recorded too, after the domain
      // transaction has committed.
      if (registeredDomain) {
        await appendOperatorEntry(tx, {
          actor: `operator:${args.by ?? os.userInfo().username}`,
          action: 'tenant.custom_domain_registered_by_operator',
          target: `tenant:${tenant!.id}`,
          at: new Date().toISOString(),
        })
      }
    })

    return {
      tenantId: tenant.id, slug: tenant.slug, created,
      steppedOverStance: stance.biting, enabledLocalLogin,
      inviteUrl: `${origin}/invite?token=${invite.token}`,
      expiresAt: invite.expiresAt,
      ...(registeredDomain ? { registeredDomain } : {}),
    }
  } finally {
    await db.release()
  }
}

/**
 * The workspace's own address, from the shape the deployment declared.
 *
 * Throws on doubt, because a wrong invite link would be handed to someone who cannot use it.
 */
function renderTenantOrigin(slug: string): string {
  // A single-workspace deployment has one address and no template. The address is WKS_PUBLIC_BASE_URL.
  if (singleTenantSlug() !== null) {
    const single = singleTenantStep(process.env.WKS_PUBLIC_BASE_URL)
    if (single.url) return single.url
    throw new Error(
      `no address to put in the invite link — ${single.ranOut.join(', ')}. ` +
      'Pass --origin=https://your.host, or set WKS_PUBLIC_BASE_URL to this deployment\'s address.',
    )
  }
  const address = readTenantUrlTemplate()
  if (!address.ok) {
    throw new Error(
      `no address to put in the invite link — ${address.why}. ` +
      `Pass --origin=https://your.host to address this deployment directly, or set the template.`,
    )
  }
  return address.render(slug)
}

/** Operator-facing summary of what the command changed. */
export function renderLocalAdmin(r: LocalAdminResult): string[] {
  const out = [
    `${r.created ? 'created' : 'recovered'} tenant ${r.slug} (${r.tenantId})`,
    r.enabledLocalLogin
      ? 'password sign-in: turned ON for this tenant (the invite cannot be issued without it)'
      : 'password sign-in: already on',
  ]
  if (r.steppedOverStance) {
    out.push('WARNING: this tenant requires SSO. The recovery stepped over that stance to issue a password invite.')
    out.push('         The stance itself was not changed — it still applies to everyone else, and to this')
    out.push('         person once they are in. Recorded in the operator ledger as tenant.sso_stance_overridden.')
  }
  if (r.registeredDomain) {
    // No DNS check is run. Until the hostname points here, ACME validation keeps failing and
    // uses up its retry budget, so say so up front.
    out.push(`custom domain registered: ${r.registeredDomain} (recorded verified — no DNS challenge was run)`)
    out.push(`  point ${r.registeredDomain} at this server's address before relying on it — a certificate`)
    out.push('  request will not succeed, and mail will link to a host that answers nothing, until it does.')
  }
  out.push(`first-admin invite (expires ${r.expiresAt.toISOString()}):`)
  out.push(`  ${r.inviteUrl}`)
  return out
}

// Exported so a wrapper can run the same command in a different app composition.
export async function cliMain(): Promise<void> {
  const argv = process.argv.slice(2)
  const flag = (name: string): string | undefined =>
    argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=')
  const positional = argv.filter((a) => !a.startsWith('--'))
  const [slug, email] = positional
  if (!slug || !email) {
    console.error('usage: pnpm tenant:local-admin <tenantSlug> <email> [--create] [--plan=free] [--by=<operator>] [--origin=https://…] [--domain=docs.example.com]')
    process.exit(2)
  }
  // requireAdminUrl names the missing variable. postgres(undefined) would fall back to PGHOST.
  const sql = postgres(requireAdminUrl('local-admin'))
  try {
    const res = await createLocalAdmin(sql, {
      slug, email,
      create: argv.includes('--create'),
      ...(flag('plan') ? { plan: flag('plan')! } : {}),
      ...(flag('by') ? { by: flag('by')! } : {}),
      ...(flag('origin') ? { origin: flag('origin')! } : {}),
      ...(flag('domain') ? { domain: flag('domain')! } : {}),
    })
    for (const line of renderLocalAdmin(res)) console.log(line)
  } catch (e) {
    console.error(`tenant:local-admin failed — ${(e as Error).message}`)
    process.exitCode = 1
  } finally {
    await sql.end()
  }
}

// The URL must match exactly. A wrapper with the same basename imports this module, so `endsWith` would misfire.
if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:local-admin') // before anything the run can fail on
  void cliMain()
}
