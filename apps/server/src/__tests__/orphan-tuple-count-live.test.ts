// Runs the orphan-tuple count against real OpenFGA and Postgres, including a promoted tenant. Only the
// clock is simulated. It scans the whole store, so every tuple written here is deleted afterwards.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples, groupFgaId, runInAuthzScope, SYSTEM_SCOPE } from '@wikistead/authz'
import { namespaceSchema, provisionNamespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import { scanStore, deriveLiveSet, judge, GRACE_MS } from '../scripts/orphan-tuple-count.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const T1 = `orphcount_${STAMP}` // logical: the planted orphan and the grant-only group
const T2 = `orphcountns_${STAMP}` // promoted: a page created after promotion
const SUB = 'dev-user'
const GRANT_ONLY_GROUP = `orphcount-grant-only-${STAMP}`

const deadPageId = randomUUID()        // a page row that will be deleted, tuple left behind
const space1 = randomUUID() // pages need a space_id (composite FK)
const space2 = randomUUID()
const roleId = randomUUID()
const assignmentId = randomUUID()
let nsPageId = ''                      // a page whose row exists only in ns_<T2>
const grantGroupHash = () => groupFgaId(T1, GRANT_ONLY_GROUP)

const writtenTuples: { user: string; relation: string; object: string }[] = []
const write = async (t: { user: string; relation: string; object: string }) => {
  await writeTuples(fgaClient, [t])
  writtenTuples.push(t)
}

// Evaluated a day past the grace period.
const AGED = () => Date.now() + GRACE_MS + 60_000

let scanned: Awaited<ReturnType<typeof scanStore>> = []
let live: Awaited<ReturnType<typeof deriveLiveSet>>

beforeAll(async () => {
  for (const t of [T1, T2]) {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${t}, ${t}, 'business', 'logical') ON CONFLICT (id) DO NOTHING`
  }
  await admin.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${T1}, true)`
    await tx`INSERT INTO members (tenant_id, sub, role) VALUES (${T1}, ${SUB}, 'admin')`
    await tx`INSERT INTO spaces (tenant_id, id, name) VALUES (${T1}, ${space1}, 'orphcount')`
    // A page row that is deleted below, leaving its tuple.
    await tx`INSERT INTO pages (tenant_id, id, space_id, title, created_by) VALUES (${T1}, ${deadPageId}, ${space1}, 'orphcount doomed', ${`user:${SUB}`})`
    // A group that only a grant names. No member belongs to it.
    await tx`INSERT INTO roles (id, tenant_id, name, capabilities) VALUES (${roleId}, ${T1}, ${'orphcount-role'}, ${tx.array(['space.view'])})`
    await tx`INSERT INTO role_assignments (id, tenant_id, role_id, resource_type, resource_id, principal, group_name)
             VALUES (${assignmentId}, ${T1}, ${roleId}, 'space', ${space1}, ${`group:${GRANT_ONLY_GROUP}#member`}, ${GRANT_ONLY_GROUP})`
  })

  // A page created after promotion exists only in the tenant's own schema.
  await admin.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${T2}, true)`
    await tx`INSERT INTO members (tenant_id, sub, role) VALUES (${T2}, ${SUB}, 'admin')`
    await tx`INSERT INTO spaces (tenant_id, id, name) VALUES (${T2}, ${space2}, 'orphcount ns')`
  })
  await provisionNamespaceSchema(T2, admin)
  await promoteTenantToNamespace({ id: T2, slug: T2, plan: 'business', isolation: 'logical' } as Tenant, admin)
  await admin`UPDATE tenants SET isolation = 'namespace' WHERE id = ${T2}`
  nsPageId = randomUUID()
  await admin.unsafe(
    `INSERT INTO ${namespaceSchema(T2)}.pages (tenant_id, id, space_id, title, created_by) VALUES ($1, $2, $3, $4, $5)`,
    [T2, nsPageId, space2, 'orphcount after promotion', `user:${SUB}`],
  )

  // The model only accepts `manage_direct` for a user here.
  await write({ user: `user:${SUB}`, relation: 'manage_direct', object: `page:${deadPageId}` })
  await write({ user: `user:${SUB}`, relation: 'manage_direct', object: `page:${nsPageId}` })
  await write({ user: `user:${SUB}`, relation: 'member', object: `group:${grantGroupHash()}` })

  // Delete the row and keep the tuple.
  await admin`DELETE FROM pages WHERE tenant_id = ${T1} AND id = ${deadPageId}`

  await runInAuthzScope(SYSTEM_SCOPE, async () => {
    scanned = await scanStore(fgaClient) // store first, then the database
    live = await deriveLiveSet(pool as unknown as postgres.Sql)
  })
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, writtenTuples).catch(() => {})
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespaceSchema(T2)} CASCADE`).catch(() => {})
  for (const t of [T1, T2]) {
    // Role rows count against the page cap other suites check.
    await admin`DELETE FROM role_assignments WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM roles WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM pages WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${t}`.catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${t}`.catch(() => {})
  }
  await admin.end()
  await pool.end()
}, 120_000)

const found = (object: string, report = judge(scanned, live, AGED())) =>
  report.orphanTuples.filter((t) => t.object === object)

describe('scan and derivation against real services', () => {
  it('reads tuples from the store', () => {
    expect(scanned.length, 'store scan came back empty').toBeGreaterThan(0)
    expect(scanned.some((t) => t.object === `page:${deadPageId}`), 'the planted tuple is not in the scan').toBe(true)
  })

  it('derives from every tenant', () => {
    expect(live.total, 'the tenant registry read empty').toBeGreaterThan(0)
    expect(live.derived, 'a tenant failed to derive').toBe(live.total)
  })

  it('finds the planted orphan', () => {
    // Other writers leave tuples without rows in this store, so check identity. A count would be unreliable.
    expect(found(`page:${deadPageId}`).length, 'the tuple whose page row was deleted was not reported').toBe(1)
  })

  it('reports a young orphan as in grace', () => {
    // Otherwise a page created during the scan would look orphaned.
    const now = judge(scanned, live, Date.now())
    expect(now.orphanTuples.some((t) => t.object === `page:${deadPageId}`), 'a tuple minutes old was called an orphan').toBe(false)
    expect(now.inGrace['page'] ?? 0, 'the young tuple was not counted as in-grace either').toBeGreaterThan(0)
  })

  it('reads a promoted tenant from its own schema', () => {
    // Only rows created after promotion are missing from public.
    expect(live.objects.get('page')!.has(nsPageId), 'a page created after promotion is missing from the live set').toBe(true)
    expect(found(`page:${nsPageId}`).length, 'a promoted tenant\'s live page was reported as an orphan').toBe(0)
  })

  it('the row is absent from public', async () => {
    const inPublic = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM public.pages WHERE id = ${nsPageId}`
    expect(inPublic[0]!.n, 'the row should not be in public').toBe(0)
  })

  it('a group named only by a grant is not an orphan', () => {
    expect(live.objects.get('group')!.has(grantGroupHash()), 'the grant-only group is missing from the live set').toBe(true)
    expect(found(`group:${grantGroupHash()}`).length, 'a group named only by a grant was reported as an orphan').toBe(0)
  })
})
