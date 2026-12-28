// Count the tuples whose object no longer exists: `pnpm fga:orphans`.
//
// Sweeps delete tuples by the object ids of rows they are removing, so a tuple whose row is already
// gone (e.g. a member's group tuple after a failed delete in routes/members.ts) is never cleaned
// up. This command only counts them and deletes nothing.
//   - Orphanhood is decided by object. Several relations (space grants, share links,
//     visibility markers) have no database row at all.
//   - The live set covers every tenant through the resolver, including promoted `ns_*` schemas.
//   - The store is read before the database, so objects created mid-scan are not reported.
import postgres from 'postgres'
import { OpenFgaClient } from '@openfga/sdk'
import { fgaClient, groupFgaId, runInAuthzScope, SYSTEM_SCOPE, resolveFgaReadOnly } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { acquireTenantDb } from '../db/tenant-db.js'
import { knownGroupNames } from '../auth/group-sync.js'
import { pool } from '../db/pool.js'
import { resolveTenantPlan, TENANT_PLAN_COLUMNS, type TenantPlanRow } from '../plan.js'
import { bootErrorTracking } from '@wikistead/hooks'

/** A tuple younger than this is reported as in-grace, never as an orphan. */
export const GRACE_MS = 24 * 60 * 60 * 1000

/** Object types the database can confirm. Other types are reported as unreconciled. */
export const RECONCILED_TYPES = ['page', 'space', 'template', 'tenant', 'group'] as const
export type ReconciledType = (typeof RECONCILED_TYPES)[number]

export type ScannedTuple = { user: string; relation: string; object: string; writtenAt?: Date }

export type OrphanReport = {
  tenantsDerived: number
  tenantsTotal: number
  tuplesRead: number
  liveObjects: Record<string, number>
  orphans: Record<string, number>
  inGrace: Record<string, number>
  unreconciledTypes: Record<string, number>
  /** Every orphan tuple, in addition to the counts. */
  orphanTuples: ScannedTuple[]
}

/**
 * Relations on a live object whose `user:` subject must still be a member. Listed per relation, not
 * per type: other `tenant` relations (space creation, API keys, group admins) must not be swept.
 */
const PER_TUPLE_EXCEPTIONS = [
  { type: 'group', relations: ['member'] },
  { type: 'tenant', relations: ['member', 'admin'] },
] as const

/** One untyped scan, because the API rejects a type-only object filter. */
export async function scanStore(fga: OpenFgaClient): Promise<ScannedTuple[]> {
  const out: ScannedTuple[] = []
  let continuationToken: string | undefined
  do {
    const res = await fga.read({}, { ...(continuationToken ? { continuationToken } : {}), pageSize: 100 })
    for (const t of res.tuples ?? []) {
      const k = t.key
      if (!k?.user || !k.relation || !k.object) continue
      out.push({ user: k.user, relation: k.relation, object: k.object, writtenAt: t.timestamp ? new Date(t.timestamp) : undefined })
    }
    continuationToken = res.continuation_token || undefined
  } while (continuationToken)
  return out
}

export type LiveSet = {
  objects: Map<string, Set<string>>
  /** Group hash → tenant, so a `group:<hash>` tuple is checked against its own tenant. */
  groupHashToTenant: Map<string, string>
  /** Subs with a members row, per tenant. */
  membersByTenant: Map<string, Set<string>>
  derived: number
  total: number
}

/**
 * Derive the live set from every tenant, through the resolver.
 *
 * `members`, `pages` and `spaces` use FORCE RLS, so without `app.tenant_id` the runtime role reads
 * zero rows and every tuple looks orphaned. The resolver sets `app.tenant_id` and, for a promoted
 * tenant, `search_path`.
 */
export async function deriveLiveSet(sql: postgres.Sql): Promise<LiveSet> {
  const tenants = await sql<({ id: string; slug: string; isolation: string } & TenantPlanRow)[]>`
    SELECT id, slug, isolation, ${sql(TENANT_PLAN_COLUMNS)} FROM tenants`
  const objects = new Map<string, Set<string>>()
  for (const t of RECONCILED_TYPES) objects.set(t, new Set())
  const groupHashToTenant = new Map<string, string>()
  const membersByTenant = new Map<string, Set<string>>()
  // `tenants` has no RLS, so it is read on the handle passed in.
  for (const row of tenants) objects.get('tenant')!.add(row.id)

  let derived = 0
  for (const row of tenants) {
    const tenant = { id: row.id, slug: row.slug, isolation: row.isolation, plan: resolveTenantPlan(row).plan } as unknown as Tenant
    // A failure aborts the run: `page:<id>` carries no tenant, so one tenant's tuples cannot be
    // excluded from the store-wide scan.
    const db = await acquireTenantDb(tenant)
    try {
      for (const [type, table] of [['page', 'pages'], ['space', 'spaces'], ['template', 'templates']] as const) {
        const rows = await db.sql<{ id: string }[]>`SELECT id FROM ${db.sql(table)}`
        for (const r of rows) objects.get(type)!.add(r.id)
      }
      for (const name of await knownGroupNames(db)) {
        const hash = groupFgaId(row.id, name)
        const seen = groupHashToTenant.get(hash)
        // An overwrite would check the group against the wrong tenant.
        if (seen && seen !== row.id) throw new Error(`group hash collision: ${hash} in ${seen} and ${row.id}`)
        groupHashToTenant.set(hash, row.id)
        objects.get('group')!.add(hash)
      }
      const members = await db.sql<{ sub: string }[]>`SELECT sub FROM members`
      membersByTenant.set(row.id, new Set(members.map((m) => m.sub)))
      derived++
    } finally {
      await db.release()
    }
  }
  return { objects, groupHashToTenant, membersByTenant, derived, total: tenants.length }
}

/** Compare scanned tuples with the live set. Pure, so the rules are testable without a store. */
export function judge(tuples: ScannedTuple[], live: LiveSet, now = Date.now()): OrphanReport {
  const orphans: Record<string, number> = {}
  const inGrace: Record<string, number> = {}
  const unreconciledTypes: Record<string, number> = {}
  const liveObjects: Record<string, number> = {}
  const orphanTuples: ScannedTuple[] = []
  for (const t of RECONCILED_TYPES) liveObjects[t] = live.objects.get(t)?.size ?? 0

  for (const tuple of tuples) {
    const [type, id] = [tuple.object.split(':')[0] ?? '', tuple.object.slice(tuple.object.indexOf(':') + 1)]
    if (!(RECONCILED_TYPES as readonly string[]).includes(type)) {
      unreconciledTypes[type] = (unreconciledTypes[type] ?? 0) + 1
      continue
    }
    const objectLives = live.objects.get(type)!.has(id)
    let orphan = !objectLives
    if (objectLives) {
      // The object exists, but the tuple's subject may no longer be a member of the tenant.
      const exception = PER_TUPLE_EXCEPTIONS.find((e) => e.type === type && (e.relations as readonly string[]).includes(tuple.relation))
      if (exception && tuple.user.startsWith('user:')) {
        const sub = tuple.user.slice('user:'.length)
        // Check membership in the object's own tenant. A sub can belong to several tenants.
        const tenantId = type === 'group' ? live.groupHashToTenant.get(id) : id
        const roster = tenantId ? live.membersByTenant.get(tenantId) : undefined
        if (roster && !roster.has(sub)) orphan = true
      }
    }
    if (!orphan) continue
    if (tuple.writtenAt && now - tuple.writtenAt.getTime() < GRACE_MS) {
      inGrace[type] = (inGrace[type] ?? 0) + 1
      continue
    }
    orphans[type] = (orphans[type] ?? 0) + 1
    orphanTuples.push(tuple)
  }
  return { tenantsDerived: live.derived, tenantsTotal: live.total, tuplesRead: tuples.length, liveObjects, orphans, inGrace, unreconciledTypes, orphanTuples }
}

/**
 * Whether the run's result can be trusted. Fails when fewer tenants were derived than exist, when
 * there are no tenants, or when the store returned no tuples: an empty scan cannot be told apart
 * from a broken read (wrong store id, expired token), so it is never reported as clean.
 */
export type OrphanVerdict = { ok: true } | { ok: false; reason: string }
export function verdict(report: OrphanReport): OrphanVerdict {
  if (report.tenantsDerived !== report.tenantsTotal) {
    return { ok: false, reason: `derived ${report.tenantsDerived} of ${report.tenantsTotal} tenants; the run covered less than the registry.` }
  }
  if (report.tenantsTotal === 0) {
    return { ok: false, reason: 'the registry answered zero tenants, which is a broken read rather than an empty deployment.' }
  }
  if (report.tuplesRead === 0) {
    return {
      ok: false,
      reason: 'the store read returned zero tuples. Either the read is broken (wrong store, expired token, an '
        + 'empty first page) or this deployment has never written a tuple; the run cannot tell which, so this '
        + 'is not a clean result.',
    }
  }
  return { ok: true }
}

export async function countOrphanTuples(sql: postgres.Sql, fga: OpenFgaClient): Promise<OrphanReport> {
  const tuples = await scanStore(fga) // store first, see the header
  const live = await deriveLiveSet(sql)
  return judge(tuples, live)
}

const isMain = process.argv[1]?.endsWith('orphan-tuple-count.ts') || process.argv[1]?.endsWith('orphan-tuple-count.js')
if (isMain) {
  await bootErrorTracking('job:orphan-tuple-count') // before anything the run can fail on
  await resolveFgaReadOnly(process.env, { who: 'orphan-tuple-count' }) // the environment often names no store
  // A standalone command does not get the authz scope the drain worker sets up for itself.
  await runInAuthzScope(SYSTEM_SCOPE, async () => {
    const report = await countOrphanTuples(pool as unknown as postgres.Sql, fgaClient)
    const fmt = (r: Record<string, number>) => Object.entries(r).map(([k, v]) => `${k}=${v}`).join(' ') || 'none'
    console.log(`fga:orphans — ${report.tuplesRead} tuple(s) read, ${report.tenantsDerived}/${report.tenantsTotal} tenant(s) derived`)
    console.log(`  live objects   ${fmt(report.liveObjects)}`)
    console.log(`  orphans        ${fmt(report.orphans)}`)
    console.log(`  in grace       ${fmt(report.inGrace)}`)
    console.log(`  unreconciled   ${fmt(report.unreconciledTypes)}`)
    // Fail with a non-zero exit as well as a message.
    const v = verdict(report)
    if (!v.ok) {
      console.error(`fga:orphans failed: ${v.reason}`)
      process.exit(1)
    }
  })
  await pool.end()
}
