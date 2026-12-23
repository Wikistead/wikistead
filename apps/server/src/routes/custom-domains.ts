import { captureError } from '@wikistead/hooks'
import { customDomainTarget } from '../custom-domain-target-sink.js'
import { randomBytes } from 'node:crypto'
import type { Sql } from 'postgres'
import type IORedis from 'ioredis'
import { requireTenantAdmin, runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { mayDoExternalWork } from '../site-gate.js'
import type { FastifyInstance } from 'fastify'
import { resolveEntitlements, isManagedDeployment, LEVER_CATALOG } from '@wikistead/entitlements'
import { passkeysStrandedBy } from '../auth/passkeys.js'
import { secondFactorStance } from '../auth/factor-policy.js'
import { destroyAllTenantSessions } from '../auth/session.js'
import { emit } from '@wikistead/events'
import { entitlementDenied } from '../entitlement-ux.js'
import { pool } from '../db/pool.js'
import { withTenantTx, listActiveTenantIds, type TenantDb } from '../db/index.js'
import { CHALLENGE_PREFIX, txtChallengePresent, type ResolveTxt } from '../auth/dns-challenge.js'
import { problem } from '../problem.js'

// Custom domains: add, prove ownership with a DNS TXT challenge, verify (mirrored to
// tenants.custom_domain for host resolution), and revoke. Certificates are only issued for verified
// domains, so nobody can obtain one for a host they do not control.

// Lowercased FQDN, no scheme/path/port, at most 253 chars. Shared with operator registration.
export function normalizeDomain(raw: string): string {
  const d = (raw ?? '').trim().toLowerCase()
  if (!/^(?=.{1,253}$)([a-z0-9](-?[a-z0-9])*\.)+[a-z]{2,}$/.test(d)) {
    throw Object.assign(new Error('invalid domain'), { statusCode: 400, code: 'invalid_domain' })
  }
  return d
}

export interface CustomDomainView {
  domain: string; status: string; verifiedAt: Date | null
  // The TXT record that proves ownership.
  challengeRecord: string; challengeValue: string
  /** Members who would lose a passkey if this domain started serving the tenant. Zero hides the warning. */
  passkeysStranded?: number
  /**
   * `dns` (proved through the web route) or `shell` (registered with `local-admin --domain`). Shell
   * rows cannot be re-proved through the web, so the UI must not offer to delete them.
   */
  source: string
}

function toView(row: { domain: string; verification_token: string; status: string; verified_at: Date | null; source?: string }): CustomDomainView {
  return {
    domain: row.domain, status: row.status, verifiedAt: row.verified_at,
    challengeRecord: `${CHALLENGE_PREFIX}.${row.domain}`, challengeValue: row.verification_token,
    // Schemas without a `source` column hold only DNS-proved rows.
    source: row.source ?? 'dns',
  }
}

/** How many custom domains one response may carry. */
export const CUSTOM_DOMAINS_PAGE_LIMIT = 100

export interface CustomDomainsPage { domains: CustomDomainView[]; nextCursor: string | null }

export async function listCustomDomains(
  db: TenantDb,
  args: { limit?: number; cursor?: string } = {},
): Promise<CustomDomainsPage> {
  // Bounded because each row also costs a passkeysStrandedBy query. Keyset on domain, which is
  // unique, so no tiebreaker is needed.
  const limit = Math.min(500, Math.max(1, args.limit ?? CUSTOM_DOMAINS_PAGE_LIMIT))
  const after = args.cursor ?? null
  type Row = { domain: string; verification_token: string; status: string; verified_at: Date | null; source?: string }
  const cursor = after != null ? db.sql`AND domain > ${after}` : db.sql``
  // Namespace schemas promoted before the `source` column existed lack it (42703). Such schemas
  // cannot hold shell rows, so retry without the column.
  const rows = await db.sql<Row[]>`
    SELECT domain, verification_token, status, verified_at, source FROM custom_domains
     WHERE TRUE ${cursor} ORDER BY domain LIMIT ${limit + 1}
  `.catch(async (e: { code?: string }) => {
    if (e?.code !== '42703') throw e
    return db.sql<Row[]>`
      SELECT domain, verification_token, status, verified_at FROM custom_domains
       WHERE TRUE ${cursor} ORDER BY domain LIMIT ${limit + 1}
    `
  })
  // Passkeys are bound to the RP ID, so moving hosts invalidates them. Counted per domain: a domain
  // already serving the tenant strands nobody.
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  const views = page.map(toView)
  return {
    domains: await Promise.all(views.map(async (v) => ({ ...v, passkeysStranded: await passkeysStrandedBy(db, v.domain) }))),
    nextCursor: hasMore && last ? last.domain : null,
  }
}

// Add a pending custom domain. Entitlement-gated, and a domain claimed by any tenant is a 409.
export async function addCustomDomain(
  db: TenantDb,
  args: { tenantId: string; plan: string; domain: string },
): Promise<CustomDomainView> {
  if (!resolveEntitlements(args.plan).customDomain) {
    throw entitlementDenied('custom_domain', 'custom domains are not available on this plan')
  }
  const domain = normalizeDomain(args.domain)
  const token = randomBytes(24).toString('base64url')
  try {
    const [row] = await db.sql<{ domain: string; verification_token: string; status: string; verified_at: Date | null }[]>`
      INSERT INTO custom_domains (tenant_id, domain, verification_token)
      VALUES (${args.tenantId}, ${domain}, ${token})
      RETURNING domain, verification_token, status, verified_at
    `
    emit({ type: 'tenant.custom_domain_added', tenantId: args.tenantId, domain })
    return toView(row)
  } catch (e) {
    if ((e as { code?: string }).code === '23505') { // unique_violation
      throw Object.assign(new Error('domain already in use'), { statusCode: 409, code: 'domain_taken' })
    }
    throw e
  }
}

// Check the DNS TXT challenge and activate the domain (mirrored to tenants.custom_domain).
// With `opts.valkey`, also ends every session in the tenant, since cookies are host-scoped. It is done here
// so no caller can forget it. `resolveTxt` is injectable for tests.
export async function verifyCustomDomain(
  db: TenantDb,
  args: { tenantId: string; domain: string },
  opts: { resolveTxt?: ResolveTxt; valkey?: IORedis } = {},
): Promise<{ verified: boolean }> {
  const domain = normalizeDomain(args.domain)
  const [row] = await db.sql<{ verification_token: string; status: string }[]>`
    SELECT verification_token, status FROM custom_domains WHERE domain = ${domain}
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })

  // Same check as enrolment domains.
  if (!(await txtChallengePresent(domain, row.verification_token, opts.resolveTxt))) {
    throw Object.assign(new Error('DNS challenge not found yet'), { statusCode: 400, code: 'not_verified' })
  }

  // Reset last_ok_at, the liveness sweep's grace anchor. Status and mapping change in one
  // transaction so a crash cannot leave a live host on an unverified domain.
  await db.tx(async (tx) => {
    await tx`UPDATE custom_domains SET status = 'verified', verified_at = now(), last_ok_at = now(),
                    check_failures = 0, auto_demoted_at = NULL
             WHERE tenant_id = ${args.tenantId} AND domain = ${domain}`
    await syncDomainMapping(tx, args.tenantId)
  })
  emit({ type: 'tenant.custom_domain_verified', tenantId: args.tenantId, domain })
  // Read members after the commit so nobody added in the meantime is missed.
  if (opts.valkey) {
    const members = await db.sql<{ sub: string }[]>`SELECT sub FROM members`
    await destroyAllTenantSessions(opts.valkey, args.tenantId, members.map((m) => m.sub))
  }
  return { verified: true }
}

// Periodic re-verification. A domain whose TXT record disappears would otherwise keep being used in
// mail links. Demotes verified to pending only after DEMOTE_AFTER consecutive failures and GRACE_MS
// since the last success, and pressing Verify again restores it. Checks ownership only, without testing reachability.
//
// Rows are read per tenant inside withTenantTx because custom_domains is under RLS and namespace
// tenants keep rows in their own schema. Namespace schemas promoted before later custom_domains
// migrations lack columns, which surfaces as a logged per-tenant error. last_checked_at and
// last_ok_at are separate so the grace window is not reset on every tick. Writes are conditional
// so overlapping sweeps cannot demote twice.
export const DEMOTE_AFTER = 3
export const GRACE_MS = 24 * 60 * 60 * 1000

type DomainRow = {
  domain: string; verification_token: string; check_failures: number
  verified_at: Date | null; last_ok_at: Date | null; status: string; auto_demoted_at: Date | null
}

// Set tenants.custom_domain to the newest verified row (or NULL), the same rule tenantBaseUrl uses,
// so host resolution and mail links agree when a tenant has several domains. Every status change
// calls this in the same transaction.
async function syncDomainMapping(tx: Sql, tenantId: string): Promise<void> {
  // Filter on tenant_id as well as RLS in case a handle arrives without tenant scope.
  const [live] = await tx<{ domain: string }[]>`
    SELECT domain FROM custom_domains WHERE tenant_id = ${tenantId} AND status = 'verified'
    ORDER BY verified_at DESC LIMIT 1`
  await tx`UPDATE tenants SET custom_domain = ${live?.domain ?? null} WHERE id = ${tenantId}`
}

export async function recheckCustomDomains(
  opts: { resolveTxt?: ResolveTxt; now?: Date; demoteAfter?: number; graceMs?: number } = {},
): Promise<{ checked: number; demoted: string[]; restored: string[] }> {
  const now = opts.now ?? new Date()
  const demoteAfter = opts.demoteAfter ?? DEMOTE_AFTER
  const graceMs = opts.graceMs ?? GRACE_MS
  // Every active tenant, including those whose mapping drifted to NULL. Workspaces being removed are
  // excluded by listActiveTenantIds.
  const tenants = await listActiveTenantIds(pool)
  const demoted: string[] = []
  const restored: string[] = []
  let checked = 0
  for (const tenant of tenants) {
    // One failing tenant must not stop the others.
    try {
      // Verified rows plus rows this sweep demoted, so a resolver outage can recover on its own.
      // Shell-registered rows have no TXT record and are skipped.
      const rows = await withTenantTx(tenant.id, async (tx) => tx<DomainRow[]>`
        SELECT domain, verification_token, check_failures, verified_at, last_ok_at, status, auto_demoted_at
        FROM custom_domains
        WHERE (status = 'verified' OR (status = 'pending' AND auto_demoted_at IS NOT NULL))
          AND source <> 'shell'
        ORDER BY domain`)
      for (const row of rows) {
        checked++
        let present: boolean
        try {
          present = await txtChallengePresent(row.domain, row.verification_token, opts.resolveTxt)
        } catch {
          present = false // counts as one failure
        }

        if (row.status !== 'verified') {
          if (!present) continue
          const back = await withTenantTx(tenant.id, async (tx) => {
            const res = await tx`
              UPDATE custom_domains SET status = 'verified', verified_at = ${now}, last_ok_at = ${now},
                     last_checked_at = ${now}, check_failures = 0, auto_demoted_at = NULL
              WHERE domain = ${row.domain} AND status = 'pending' AND auto_demoted_at IS NOT NULL`
            if (res.count > 0) await syncDomainMapping(tx, tenant.id)
            return res.count
          })
          if (back > 0) {
            console.warn('[custom-domains] restored pending→verified: the domain proved ours again', { tenantId: tenant.id, domain: row.domain })
            emit({ type: 'tenant.custom_domain_verified', tenantId: tenant.id, domain: row.domain })
            restored.push(row.domain)
          }
          continue
        }

        if (present) {
          await withTenantTx(tenant.id, async (tx) => {
            await tx`UPDATE custom_domains SET check_failures = 0, last_checked_at = ${now}, last_ok_at = ${now}
                     WHERE domain = ${row.domain} AND status = 'verified'`
            await syncDomainMapping(tx, tenant.id)
          })
          continue
        }
        // Before any successful sweep, the anchor is the manual verification.
        const lastGood = row.last_ok_at ?? row.verified_at ?? now
        const pastGrace = now.getTime() - new Date(lastGood).getTime() >= graceMs
        const willDemote = row.check_failures + 1 >= demoteAfter && pastGrace
        const affected = await withTenantTx(tenant.id, async (tx) => {
          // Compare-and-set on the counter too, so a manual Verify that reset it while this probe ran
          // is not undone.
          const res = willDemote
            ? await tx`UPDATE custom_domains SET status = 'pending', check_failures = check_failures + 1,
                              last_checked_at = ${now}, auto_demoted_at = ${now}
                       WHERE domain = ${row.domain} AND status = 'verified' AND check_failures = ${row.check_failures}`
            : await tx`UPDATE custom_domains SET check_failures = check_failures + 1, last_checked_at = ${now}
                       WHERE domain = ${row.domain} AND status = 'verified' AND check_failures = ${row.check_failures}`
          if (willDemote && res.count > 0) await syncDomainMapping(tx, tenant.id)
          return res.count
        })
        if (willDemote && affected > 0) {
          console.warn('[custom-domains] demoted verified→pending after sustained DNS failure', {
            tenantId: tenant.id, domain: row.domain, failures: row.check_failures + 1, lastOkAt: lastGood,
          })
          emit({ type: 'tenant.custom_domain_unverified', tenantId: tenant.id, domain: row.domain })
          demoted.push(row.domain)
        }
      }
    } catch (err) {
      // Includes namespace schemas missing newer columns.
      console.error('[custom-domains] tenant skipped; next sweep retries', { tenantId: tenant.id, err })
    }
  }
  return { checked, demoted, restored }
}

// Not re-entrant: a sweep slower than the interval would otherwise count the same failure twice.
export const DEFAULT_RECHECK_MS = 6 * 60 * 60 * 1000

// An empty value would read as 0 (disabling the sweep) and `6h` as NaN (a hot loop), so anything
// that is not a finite number falls back to the default with a warning.
export function recheckIntervalFromEnv(raw: string | undefined, fallback = DEFAULT_RECHECK_MS): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    console.warn('[custom-domains] CUSTOM_DOMAIN_RECHECK_MS is not a number; using the default', { raw, fallback })
    return fallback
  }
  return n
}

export function startCustomDomainRecheckWorker(intervalMs = DEFAULT_RECHECK_MS): () => void {
  // A non-positive interval disables the sweep, with a warning. Used in development, where the seeded
  // domain has no TXT record and would otherwise be demoted.
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    console.warn('[custom-domains] liveness re-verification DISABLED — a custom domain that stops being the tenant\'s will keep deciding link hosts', { intervalMs })
    return () => {}
  }
  let running = false
  const t = setInterval(async () => {
    if (running) return
    running = true
    try {
      // Only the primary site runs this, in an explicit system authz scope outside any request.
      if (!(await mayDoExternalWork('custom-domain-liveness'))) return
      await runInAuthzScope(SYSTEM_SCOPE, () => recheckCustomDomains())
    } catch (err) {
      captureError(err, { worker: 'custom-domain-liveness' })
      /* a sweep that fails retries next tick */
    } finally {
      running = false
    }
  }, intervalMs)
  t.unref?.()
  return () => clearInterval(t)
}

// Remove a custom domain: delete the row and recompute the mapping. The certificate is removed out
// of band.
export async function removeCustomDomain(db: TenantDb, args: { tenantId: string; domain: string }): Promise<void> {
  const domain = normalizeDomain(args.domain)
  // Operator-registered rows cannot be re-created by the tenant, so deleting them is refused and the
  // message names the command to use. A missing `source` column (42703) means there are no shell rows.
  const [row] = await db.sql<{ source: string }[]>`
    SELECT source FROM custom_domains WHERE tenant_id = ${args.tenantId} AND domain = ${domain}`
    .catch((e: { code?: string }) => {
      if (e?.code === '42703') return [] as { source: string }[]
      throw e
    })
  if (row?.source === 'shell') {
    throw Object.assign(
      new Error(`"${domain}" was registered by an operator and is this deployment's own entrance — remove it with \`local-admin --domain\`, not from here.`),
      { statusCode: 409, code: 'operator_managed' },
    )
  }
  // Recompute the mapping (clearing it would be wrong), so another verified domain takes over.
  await db.tx(async (tx) => {
    await tx`DELETE FROM custom_domains WHERE tenant_id = ${args.tenantId} AND domain = ${domain}`
    await syncDomainMapping(tx, args.tenantId)
  })
  emit({ type: 'tenant.custom_domain_removed', tenantId: args.tenantId, domain })
}

// Revoke every domain a tenant holds when it loses the entitlement. Returns the domains so the
// caller can print them and clean up certificates by hand.
//
// Takes `tx` as a parameter because a namespace tenant's reserved connection has no `.begin`. Its
// transactions go through `TenantDb.tx`. The admin-pool caller passes `sql.begin`.
export interface RevokeAllCustomDomainsResult {
  /** Domains removed (on dryRun, the domains that would be removed, with nothing written). */
  revoked: string[]
  /** Operator-registered rows that were skipped. */
  exempted: number
}

export async function revokeAllCustomDomains(
  db: { sql: Sql; tx: TenantDb['tx'] },
  tenantId: string,
  opts: { dryRun?: boolean } = {},
): Promise<RevokeAllCustomDomainsResult> {
  type Row = { domain: string; source?: string }
  // Operator-registered rows are kept, as in removeCustomDomain: the plan does not govern them.
  // Same 42703 retry as listCustomDomains.
  const rows = await db.sql<Row[]>`SELECT domain, source FROM custom_domains WHERE tenant_id = ${tenantId}`
    .catch(async (e: { code?: string }) => {
      if (e?.code !== '42703') throw e
      return db.sql<Row[]>`SELECT domain FROM custom_domains WHERE tenant_id = ${tenantId}`
    })
  const toRevoke = rows.filter((r) => r.source !== 'shell')
  const exempted = rows.length - toRevoke.length
  if (toRevoke.length === 0) return { revoked: [], exempted }
  const domains = toRevoke.map((r) => r.domain)
  if (opts.dryRun) return { revoked: domains, exempted }
  await db.tx(async (tx) => {
    await tx`DELETE FROM custom_domains WHERE tenant_id = ${tenantId} AND domain = ANY(${domains})`
    await syncDomainMapping(tx, tenantId)
  })
  for (const domain of domains) emit({ type: 'tenant.custom_domain_removed', tenantId, domain })
  return { revoked: domains, exempted }
}

// `local-admin --domain`: register a domain without the DNS challenge, for hosts whose first label
// is reserved (e.g. `docs.example.com`) and cannot use the web route. Not entitlement-gated: the CLI
// registers no resolver, so a plan check would only ever refuse the operator.
export async function registerCustomDomainByOperator(tenantId: string, rawDomain: string): Promise<{ domain: string }> {
  const domain = normalizeDomain(rawDomain)
  const firstLabel = domain.split('.')[0]!

  // A first label matching another workspace's slug would take over that workspace, since domain
  // lookup runs before slug lookup. Without the DNS challenge, this check is what prevents it.
  const [slugHolder] = await pool<{ id: string; slug: string }[]>`SELECT id, slug FROM tenants WHERE slug = ${firstLabel}`
  if (slugHolder && slugHolder.id !== tenantId) {
    throw Object.assign(
      new Error(`"${firstLabel}" is workspace "${slugHolder.slug}"'s own address — registering "${domain}" from the shell would take its entrance`),
      { statusCode: 409, code: 'slug_conflict' },
    )
  }

  // The UNIQUE constraint cannot see rows in namespace schemas, so check each tenant through
  // withTenantTx on the runtime pool and name the holder.
  const others = await pool<{ id: string; slug: string }[]>`SELECT id, slug FROM tenants WHERE id != ${tenantId}`
  for (const holder of others) {
    const [row] = await withTenantTx(holder.id, (tx) => tx<{ domain: string }[]>`
      SELECT domain FROM custom_domains WHERE domain = ${domain}`)
    if (row) {
      throw Object.assign(
        new Error(`"${domain}" is already registered to workspace "${holder.slug}"`),
        { statusCode: 409, code: 'domain_taken' },
      )
    }
  }

  const token = randomBytes(24).toString('base64url')
  await withTenantTx(tenantId, async (tx) => {
    // Namespace schemas promoted before the `source` column existed lack it, so report that clearly.
    try {
      await tx`SELECT source FROM custom_domains LIMIT 0`
    } catch (e) {
      if ((e as { code?: string }).code === '42703') {
        throw Object.assign(
          new Error(`tenant ${tenantId}'s custom_domains table has no "source" column — its namespace schema was promoted before migration 131 ran, and namespace schemas are not backfilled (see recheckCustomDomains's comment for the same gap)`),
          { code: 'schema_missing_source_column' },
        )
      }
      throw e
    }
    // Idempotent: an existing row is kept as is.
    await tx`
      INSERT INTO custom_domains (tenant_id, domain, verification_token, status, source, verified_at, last_ok_at)
      VALUES (${tenantId}, ${domain}, ${token}, 'verified', 'shell', now(), now())
      ON CONFLICT (domain) DO NOTHING
    `
    // verified_at must be set: a NULL sorts first in DESC order and would always win the mapping.
    await syncDomainMapping(tx, tenantId)
  })
  emit({ type: 'tenant.custom_domain_added', tenantId, domain })
  emit({ type: 'tenant.custom_domain_verified', tenantId, domain })
  return { domain }
}

/**
 * On the managed deployment, custom domains are "coming soon" while `customDomain.unshipped` is
 * set, because certificate issuance is not wired up yet. Self-hosted installs are unaffected. Only
 * the add and verify routes check it.
 */
export function customDomainsComingSoon(): boolean {
  return LEVER_CATALOG.customDomain.unshipped === true && isManagedDeployment()
}

function refuseComingSoon(): Error {
  return Object.assign(new Error('custom domains are coming soon and cannot be added or verified yet'), {
    statusCode: 404, code: 'custom_domain_coming_soon',
  })
}

export async function customDomainsPlugin(app: FastifyInstance) {
  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/admin/custom-domains', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const asked = Number.parseInt(req.query.limit ?? '', 10)
    const page = await listCustomDomains(req.db, {
      ...(Number.isFinite(asked) ? { limit: asked } : {}),
      ...(req.query.cursor ? { cursor: req.query.cursor } : {}),
    })
    // Where to point DNS for the certificate, or null if this build has none.
    return { ...page, fallbackOrigin: customDomainTarget(), comingSoon: customDomainsComingSoon() }
  })

  app.post<{ Body: { domain?: string } }>('/admin/custom-domains', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    if (customDomainsComingSoon()) throw refuseComingSoon()
    const view = await addCustomDomain(req.db, { tenantId: req.tenant.id, plan: req.tenant.plan, domain: req.body?.domain ?? '' })
    return reply.code(201).send(view)
  })

  app.post<{ Params: { domain: string }; Body: { acknowledgePasskeyLoss?: boolean } }>(
    '/admin/custom-domains/:domain/verify',
    async (req, reply) => {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
      if (customDomainsComingSoon()) throw refuseComingSoon()
      // Verifying moves the tenant to this host, which invalidates every passkey. When passkeys are
      // required this is refused outright: every account would fall back to password-only at once.
      if ((await secondFactorStance(req.db)) === 'passkey') {
        return problem(reply, 409, 'passkey_stance_blocks_move', 'this workspace requires passkeys, and every passkey stops working when the domain changes — until each member enrols a new key, their account is guarded by its password alone. Set "a passkey or an authenticator app" first, move, then require passkeys again.')
      }
      const stranded = await passkeysStrandedBy(req.db, req.params.domain)
      // Verifying also ends every session, so it always needs acknowledgement, even when no passkey
      // is lost.
      if (req.body?.acknowledgePasskeyLoss !== true) {
        return problem(reply, 409, stranded > 0 ? 'passkeys_would_be_lost' : 'sessions_would_be_lost', stranded > 0
            ? `${stranded} member${stranded === 1 ? '' : 's'} would lose every passkey: a passkey only works on the host it was created for, and they will each have to enrol again. Every member of this workspace will also be signed out and need to sign in again. Confirm to continue.`
            : 'every member of this workspace will be signed out and need to sign in again once this domain becomes the one serving it. Confirm to continue.', { passkeysStranded: stranded })
      }
      await verifyCustomDomain(req.db, { tenantId: req.tenant.id, domain: req.params.domain }, { valkey: app.valkey })
      return reply.code(204).send()
    },
  )

  app.delete<{ Params: { domain: string } }>('/admin/custom-domains/:domain', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    await removeCustomDomain(req.db, { tenantId: req.tenant.id, domain: req.params.domain })
    return reply.code(204).send()
  })
}
