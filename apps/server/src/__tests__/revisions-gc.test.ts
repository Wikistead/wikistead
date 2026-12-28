// Orphans are marked first and deleted only after the grace period.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import type { StorageDriver } from '../storage/index.js'
import { createPage } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { runRevisionGc } from '../scripts/revisions-gc.js'
import { backfillRevisionYdoc, backfillRevisionYdocAllTenants } from '../scripts/revisions-backfill.js'
import { readRevisionYdoc } from '../routes/revision-ydoc.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import type { Tenant } from '@wikistead/types'

function fakeStorage() {
  const objs = new Map<string, Uint8Array>()
  const drv = {
    objs,
    async putObject(k: string, b: Uint8Array) { objs.set(k, b) },
    async getObject(k: string) { const b = objs.get(k); if (!b) throw new Error('NoSuchKey'); return b },
    async deleteObject(k: string) { objs.delete(k) },
    async listObjects(prefix: string) { return [...objs.keys()].filter((k) => k.startsWith(prefix)) },
  }
  return drv as unknown as StorageDriver & { objs: Map<string, Uint8Array> }
}

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical', seatQuantity: null }) as Tenant
const ORPHAN = `revisions/${TENANT}/gc-orphan-${Date.now().toString(36)}`
const LIVE = `revisions/${TENANT}/gc-live-${Date.now().toString(36)}`

let db: TenantDb, spaceId: string, pageId: string

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `gc-sp-${Date.now().toString(36)}` })).id
  pageId = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title: 'gc-page' })).id
  // A LIVE revision row pointing at LIVE (ydoc_key only the offload state).
  await admin`INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by) VALUES (${TENANT}, ${pageId}, ${LIVE}, 'gc', 'user:dev-user')`
  // Clean any stray candidate rows from earlier runs of these fixed-ish keys.
  await admin`DELETE FROM revision_gc_candidates WHERE ydoc_key IN (${ORPHAN}, ${LIVE})`
}, 30_000)

afterAll(async () => {
  await admin`DELETE FROM revision_gc_candidates WHERE ydoc_key IN (${ORPHAN}, ${LIVE})`.catch(() => {})
  await admin`DELETE FROM revisions WHERE page_id = ${pageId}`.catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${pageId}`).catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pageId}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 30_000)

describe('runRevisionGc', () => {
  it('only marks an orphan on the first run and ignores live blobs', async () => {
    const storage = fakeStorage()
    await storage.putObject(ORPHAN, new Uint8Array([1]), 'application/octet-stream')
    await storage.putObject(LIVE, new Uint8Array([2]), 'application/octet-stream')

    const r = await runRevisionGc(admin, storage, { graceSeconds: 24 * 3600 })
    expect(r.deleted).toBe(0)                         // nothing deleted within grace
    expect(storage.objs.has(ORPHAN)).toBe(true)       // orphan survives (marked only)
    expect(storage.objs.has(LIVE)).toBe(true)         // live blob untouched
    const [cand] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${ORPHAN}`
    expect(cand).toBeTruthy()                          // orphan was marked
    const [liveCand] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${LIVE}`
    expect(liveCand).toBeUndefined()                  // live blob never marked
  }, 15_000) // each run walks the whole tenant registry

  it('deletes an orphan only after the grace window', async () => {
    const storage = fakeStorage()
    await storage.putObject(ORPHAN, new Uint8Array([1]), 'application/octet-stream')
    await storage.putObject(LIVE, new Uint8Array([2]), 'application/octet-stream')

    await runRevisionGc(admin, storage, { graceSeconds: 24 * 3600 })       // run 1: mark
    // Simulate grace elapsed by advancing the GC's clock past first_seen + grace.
    const future = Date.now() + 48 * 3600 * 1000
    const r2 = await runRevisionGc(admin, storage, { graceSeconds: 24 * 3600, now: future }) // run 2: delete
    expect(r2.deleted).toBe(1)
    expect(storage.objs.has(ORPHAN)).toBe(false)      // orphan reclaimed
    expect(storage.objs.has(LIVE)).toBe(true)         // live blob still safe
    const [cand] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${ORPHAN}`
    expect(cand).toBeUndefined()                       // mark cleared
  }, 15_000)

  it('unmarks a candidate that became live again', async () => {
    const storage = fakeStorage()
    await storage.putObject(ORPHAN, new Uint8Array([1]), 'application/octet-stream')
    await runRevisionGc(admin, storage, { graceSeconds: 3600 })            // run 1: mark only (within grace)
    // It is now referenced by a revision row → no longer orphan.
    await admin`INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by) VALUES (${TENANT}, ${pageId}, ${ORPHAN}, 'now-live', 'user:dev-user')`
    try {
      const r = await runRevisionGc(admin, storage, { graceSeconds: 3600, now: Date.now() + 1e9 })
      expect(r.deleted).toBe(0)                        // not deleted: it is live now (even past grace)
      expect(storage.objs.has(ORPHAN)).toBe(true)      // referenced blob preserved
      const [cand] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${ORPHAN}`
      expect(cand).toBeUndefined()                      // un-marked
    } finally {
      await admin`DELETE FROM revisions WHERE ydoc_key = ${ORPHAN}`
    }
  }, 15_000)

  it('keeps the mark and counts a failure when the object cannot be deleted', async () => {
    const storage = fakeStorage()
    await storage.putObject(ORPHAN, new Uint8Array([1]), 'application/octet-stream')
    await storage.putObject(LIVE, new Uint8Array([2]), 'application/octet-stream')
    await runRevisionGc(admin, storage, { graceSeconds: 3600 })
    storage.deleteObject = async () => { throw new Error('storage down') }
    const r = await runRevisionGc(admin, storage, { graceSeconds: 3600, now: Date.now() + 1e9 })
    expect(r).toMatchObject({ deleted: 0, failed: 1 })
    const [cand] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${ORPHAN}`
    expect(cand, 'still marked, so the next run retries').toBeTruthy()
  }, 30_000)
})

// Namespace tenants keep revisions in their own `ns_<tenant>` schema. A public-only live-set read
// would delete their live blobs.
describe('runRevisionGc + namespace isolation', () => {
  const nsTenantId = `nstest_gc_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }
  const nsPageId = `ns-gc-page-${Date.now().toString(36)}`
  const NS_LIVE = `revisions/${nsTenantId}/gc-ns-live-${Date.now().toString(36)}`

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin) // provisions the schema and switches isolation
    await admin.begin(async (tx) => {
      // `revisions` is unqualified, so set search_path to the tenant's schema before inserting.
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      // The namespace schema has no foreign keys, so a placeholder space id works.
      await tx.unsafe(
        `INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'ns-gc page')`,
        [nsPageId, nsTenantId, `ns-gc-space-${Date.now().toString(36)}`],
      )
      await tx.unsafe(
        `INSERT INTO ${schema}.revisions (tenant_id, page_id, ydoc_key, title, created_by) VALUES ($1, $2, $3, 'ns-gc', 'user:dev-user')`,
        [nsTenantId, nsPageId, NS_LIVE],
      )
    })
    await admin`DELETE FROM revision_gc_candidates WHERE ydoc_key = ${NS_LIVE}`
  }, 30_000)

  afterAll(async () => {
    await admin`DELETE FROM revision_gc_candidates WHERE ydoc_key = ${NS_LIVE}`.catch(() => {})
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('never deletes a namespace tenant\'s live revision blob', async () => {
    const storage = fakeStorage()
    await storage.putObject(NS_LIVE, new Uint8Array([9]), 'application/octet-stream')

    await runRevisionGc(admin, storage, { graceSeconds: 3600 }) // run 1: would mark if (wrongly) seen as orphan
    const [candAfterRun1] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${NS_LIVE}`
    expect(candAfterRun1).toBeUndefined() // never marked, as the ns_<tenant> scan sees it as live

    const r2 = await runRevisionGc(admin, storage, { graceSeconds: 3600, now: Date.now() + 1e9 }) // run 2: well past grace
    expect(r2.deleted).toBe(0)
    expect(storage.objs.has(NS_LIVE)).toBe(true) // the blob survives
  }, 15_000)

  // The refusal on `total === 0` or a derived/total mismatch is not exercised here: it would require
  // emptying the tenant registry on a shared stack.
})

// If DATABASE_ADMIN_URL falls back to the restricted 'app' role, FORCE RLS returns no rows and
// every live revision looks orphaned. `pool` uses that role, so it reproduces the case.
describe('runRevisionGc with a non-privileged connection', () => {
  it('throws instead of treating live revisions as orphans', async () => {
    const storage = fakeStorage()
    await expect(runRevisionGc(pool, storage, { graceSeconds: 3600 })).rejects.toThrow(/does not bypass row-level security/)
    // Without assertBypassesRls, LIVE's row would be invisible and marked as an orphan.
    const [cand] = await admin`SELECT 1 FROM revision_gc_candidates WHERE ydoc_key = ${LIVE}`
    expect(cand).toBeUndefined() // nothing was marked
  }, 15_000)
})

describe('backfillRevisionYdoc', () => {
  it('moves a legacy inline revision to storage, preserving bytes', async () => {
    // Real storage: backfill is a global batch, so other inline rows move to the real bucket too.
    const storage = new LogicalStorageDriver()
    await storage.ensureBucket()
    // A legacy row has an inline ydoc and no key.
    const bytes = Buffer.from([4, 2, 4, 2])
    const [row] = await admin<[{ id: string }]>`
      INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by)
      VALUES (${TENANT}, ${pageId}, ${bytes}, 'legacy', 'user:dev-user') RETURNING id
    `
    try {
      const r = await backfillRevisionYdoc(admin, storage, { batchSize: 500 })
      expect(r.migrated).toBeGreaterThanOrEqual(1)
      const [after] = await admin<[{ ydoc: Buffer | null; ydoc_key: string | null }]>`
        SELECT ydoc, ydoc_key FROM revisions WHERE id = ${row.id}
      `
      expect(after.ydoc).toBeNull()                       // inline bytes dropped
      expect(after.ydoc_key).toMatch(/^revisions\/tenant_dev\//) // now points at storage
      // The bytes are preserved and readable.
      const read = await readRevisionYdoc(storage, after)
      expect(Array.from(read)).toEqual([4, 2, 4, 2])
    } finally {
      await admin`DELETE FROM revisions WHERE id = ${row.id}`
    }
  })
})

// `backfillRevisionYdoc` only reaches the schema on its connection's search_path. The all-tenants
// variant must also cover `ns_<tenant>.revisions`.
describe('backfillRevisionYdocAllTenants + namespace isolation', () => {
  const nsTenantId = `nstest_bf_${Date.now().toString(36)}`
  const schema = namespaceSchema(nsTenantId)
  const nsTenant = { id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical' as const, seatQuantity: null }
  const nsPageId = `ns-bf-page-${Date.now().toString(36)}`

  beforeAll(async () => {
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
    await promoteTenantToNamespace(nsTenant, admin) // provisions the schema and switches isolation
    await admin.begin(async (tx) => {
      // `pages` and `revisions` are unqualified, so set search_path to the tenant's schema first.
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${nsTenantId}, true)`
      // The namespace schema has no foreign keys, so a placeholder space id works.
      await tx.unsafe(
        `INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'ns-bf page')`,
        [nsPageId, nsTenantId, `ns-bf-space-${Date.now().toString(36)}`],
      )
    })
  }, 30_000)

  afterAll(async () => {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
  }, 30_000)

  it('migrates an inline revision that exists only in the namespace', async () => {
    const storage = new LogicalStorageDriver()
    await storage.ensureBucket()
    const bytes = Buffer.from([9, 8, 7, 6])
    const [row] = (await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      return tx.unsafe(
        `INSERT INTO revisions (tenant_id, page_id, ydoc, title, created_by) VALUES ($1, $2, $3, 'ns-legacy', 'user:dev-user') RETURNING id`,
        [nsTenantId, nsPageId, bytes],
      )
    })) as unknown as [{ id: string }]

    try {
      // A plain admin read does not see this row.
      const [seenFromPublic] = await admin`SELECT 1 FROM revisions WHERE id = ${row.id}`
      expect(seenFromPublic).toBeUndefined()

      const r = await backfillRevisionYdocAllTenants(admin, storage, { batchSize: 500 })
      expect(r.namespaceTenants).toBeGreaterThanOrEqual(1)

      const [after] = (await admin.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
        return tx.unsafe(`SELECT ydoc, ydoc_key FROM revisions WHERE id = $1`, [row.id])
      })) as unknown as [{ ydoc: Buffer | null; ydoc_key: string | null }]
      expect(after.ydoc).toBeNull() // inline bytes dropped
      expect(after.ydoc_key).toMatch(new RegExp(`^revisions/${nsTenantId}/`)) // now points at storage
      const read = await readRevisionYdoc(storage, after)
      expect(Array.from(read)).toEqual([9, 8, 7, 6]) // bytes round-tripped
    } finally {
      await admin.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
        await tx.unsafe(`DELETE FROM revisions WHERE id = $1`, [row.id])
      }).catch(() => {})
    }
  }, 20_000)
})
