// The orphan scanner must leave keys queued for the purge outbox alone, or it would delete them before
// the outbox's 14-day grace.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import type { StorageDriver } from '../storage/index.js'
import { pruneRetentionEligibleRevisions, runRevisionGc } from '../scripts/revisions-gc.js'
import { drainStoragePurgeOutbox } from '../storage/purge-outbox.js'

const failFor = vi.hoisted(() => ({ tenantId: '' }))
vi.mock('../storage/purge-outbox.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../storage/purge-outbox.js')>()
  return {
    ...real,
    enqueueStoragePurge: (tx: Parameters<typeof real.enqueueStoragePurge>[0], args: Parameters<typeof real.enqueueStoragePurge>[1]) => {
      if (args.tenantId === failFor.tenantId) throw new Error('forced failure for this tenant only')
      return real.enqueueStoragePurge(tx, args)
    },
  }
})

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const DAY = 86_400_000

function fakeStorage() {
  const objs = new Map<string, Uint8Array>()
  return {
    objs,
    async putObject(k: string, b: Uint8Array) { objs.set(k, b) },
    async getObject(k: string) { const b = objs.get(k); if (!b) throw new Error('NoSuchKey'); return b },
    async deleteObject(k: string) { objs.delete(k) },
    async listObjects(prefix: string) { return [...objs.keys()].filter((k) => k.startsWith(prefix)) },
  } as unknown as StorageDriver & { objs: Map<string, Uint8Array> }
}

const tenantIds: string[] = []
async function newTenant(tag: string, opts: { days?: number | null; plan?: string } = {}): Promise<{ id: string; page: string }> {
  const id = `tretgc_${tag}_${STAMP}`
  const page = `pg_${tag}_${STAMP}`
  tenantIds.push(id)
  await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${id}, ${id}, ${opts.plan ?? 'business'}, 'logical')`
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${`sp_${id}`}, ${id}, 's')`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${page}, ${id}, ${`sp_${id}`}, 'p')`
  if (opts.days !== undefined) await admin`INSERT INTO tenant_settings (tenant_id, revision_retention_days) VALUES (${id}, ${opts.days})`
  return { id, page }
}
const rev = (tenantId: string, page: string, title: string, ageDays: number, key: string | null = `revisions/${tenantId}/${title}`) =>
  admin`INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by, created_at) VALUES (${tenantId}, ${page}, ${key}, ${title}, 'user:dev-user', ${new Date(Date.now() - ageDays * DAY)})`
const titles = async (page: string) => (await admin<{ title: string }[]>`SELECT title FROM revisions WHERE page_id = ${page} ORDER BY created_at DESC, id DESC`).map((r) => r.title)
const outboxKeys = async (tenantId: string) => (await admin<{ s3_key: string; source: string }[]>`SELECT s3_key, source FROM storage_purge_outbox WHERE tenant_id = ${tenantId} AND kind = 'revision_body' ORDER BY s3_key`)

afterAll(async () => {
  for (const id of tenantIds) {
    await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${id}`.catch(() => {})
    await admin`DELETE FROM revisions WHERE tenant_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE tenant_id = ${id}`.catch(() => {})
    await admin`DELETE FROM spaces WHERE tenant_id = ${id}`.catch(() => {})
    await admin`DELETE FROM tenant_settings WHERE tenant_id = ${id}`.catch(() => {})
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${namespaceSchema(id)} CASCADE`).catch(() => {})
    await admin`DELETE FROM tenants WHERE id = ${id}`.catch(() => {})
  }
  await admin.end(); await pool.end()
}, 60_000)

describe('pruneRetentionEligibleRevisions', () => {
  it('deletes only expired rows, keeps the last one and queues bodies', async () => {
    const t = await newTenant('a', { days: 10 }) // cutoff = 10 + 30 = 40 days
    await rev(t.id, t.page, 'r100', 100); await rev(t.id, t.page, 'r50', 50); await rev(t.id, t.page, 'r41', 41)
    await rev(t.id, t.page, 'r39', 39); await rev(t.id, t.page, 'r5', 5)
    const lone = `pg_lone_${STAMP}`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${lone}, ${t.id}, ${`sp_${t.id}`}, 'lone')`
    await rev(t.id, lone, 'only200', 200)

    const r = await pruneRetentionEligibleRevisions()
    expect(r.failedTenantIds).not.toContain(t.id)
    expect(await titles(t.page)).toEqual(['r5', 'r39']) // the three past the cutoff are gone
    expect(await titles(lone)).toEqual(['only200'])      // a page's last revision is never deleted
    const q = await outboxKeys(t.id)
    expect(q.map((x) => x.s3_key)).toEqual([`revisions/${t.id}/r100`, `revisions/${t.id}/r41`, `revisions/${t.id}/r50`].sort())
    expect(q.every((x) => x.source === 'producer')).toBe(true)
  }, 60_000)

  // The delete filters on `tenant_id` explicitly, so it holds even on a role that bypasses RLS.
  it('applies the cutoff of each tenant in one call', async () => {
    const a = await newTenant('xa', { days: 10 })   // cutoff 40 days
    const b = await newTenant('xb', { days: 400 })  // cutoff 430 days
    const c = await newTenant('xc')                 // never opted in
    await rev(a.id, a.page, 'a-old', 100); await rev(a.id, a.page, 'a-new', 1)
    await rev(b.id, b.page, 'b-100', 100); await rev(b.id, b.page, 'b-new', 1)
    await rev(c.id, c.page, 'c-old', 900); await rev(c.id, c.page, 'c-new', 1)

    const r = await pruneRetentionEligibleRevisions()
    expect(r.failedTenantIds).toEqual([])
    expect(await titles(a.page), 'the tenant whose cutoff has passed loses the old version').toEqual(['a-new'])
    expect(await titles(b.page), 'another tenant with a longer cutoff keeps a 100-day-old version').toEqual(['b-new', 'b-100'])
    expect(await titles(c.page), 'a tenant that never opted in keeps a 900-day-old version').toEqual(['c-new', 'c-old'])
    expect(await outboxKeys(a.id)).toHaveLength(1)
    expect(await outboxKeys(b.id)).toHaveLength(0)
    expect(await outboxKeys(c.id)).toHaveLength(0)
  })

  it('deletes nothing for a tenant that never opted in', async () => {
    const t = await newTenant('none')
    await rev(t.id, t.page, 'old', 900); await rev(t.id, t.page, 'new', 1)
    await pruneRetentionEligibleRevisions()
    expect(await titles(t.page)).toEqual(['new', 'old'])
    expect(await outboxKeys(t.id)).toEqual([])
  }, 60_000)

  it('prunes a rows of a namespace-promoted tenant', async () => {
    const t = await newTenant('ns', { days: 10 })
    await promoteTenantToNamespace({ id: t.id, slug: t.id, plan: 'business', isolation: 'logical', seatQuantity: null }, admin)
    const schema = namespaceSchema(t.id)
    await admin.unsafe(`INSERT INTO ${schema}.tenant_settings (tenant_id, revision_retention_days) VALUES ($1, 10) ON CONFLICT (tenant_id) DO UPDATE SET revision_retention_days = 10`, [t.id])
    for (const [title, age] of [['n100', 100], ['n5', 5]] as const) {
      await admin.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
        await tx`SELECT set_config('app.tenant_id', ${t.id}, true)`
        await tx.unsafe(`INSERT INTO ${schema}.revisions (tenant_id, page_id, ydoc_key, title, created_by, created_at) VALUES ($1, $2, $3, $4, 'user:dev-user', $5)`, [t.id, t.page, `revisions/${t.id}/${title}`, title, new Date(Date.now() - age * DAY)])
      })
    }
    await pruneRetentionEligibleRevisions()
    const left = (await admin.unsafe(`SELECT title FROM ${schema}.revisions WHERE page_id = $1`, [t.page])).map((x) => x.title)
    expect(left).toEqual(['n5'])
    expect((await outboxKeys(t.id)).map((x) => x.s3_key)).toEqual([`revisions/${t.id}/n100`])
  }, 60_000)
})

describe('orphan scanner leaves queued keys to the outbox grace', () => {
  it('keeps a queued body even with zero grace', async () => {
    const t = await newTenant('b1', { days: 10 })
    await rev(t.id, t.page, 'gone', 100); await rev(t.id, t.page, 'kept', 1)
    const key = `revisions/${t.id}/gone`
    const storage = fakeStorage()
    await storage.putObject(key, new Uint8Array([1]), 'application/octet-stream')
    await pruneRetentionEligibleRevisions()
    expect(await titles(t.page)).toEqual(['kept'])
    // The GC marks before deleting, so zero grace plus a second call deletes anything seen as orphan.
    await runRevisionGc(admin, storage, { graceSeconds: 0 })
    await runRevisionGc(admin, storage, { graceSeconds: 0, now: Date.now() + 1000 })
    expect(storage.objs.has(key), 'the outbox\'s grace governs this key, not the scanner\'s').toBe(true)
  }, 60_000)
})

describe('the outbox drain reclaims revision_body rows', () => {
  it('deletes the object after its 14-day grace', async () => {
    const t = await newTenant('drain', { days: 10 })
    await rev(t.id, t.page, 'old', 100); await rev(t.id, t.page, 'new', 1)
    const key = `revisions/${t.id}/old`
    const storage = fakeStorage()
    await storage.putObject(key, new Uint8Array([7]), 'application/octet-stream')
    await pruneRetentionEligibleRevisions()
    await drainStoragePurgeOutbox(storage, { batch: 500 })
    expect(storage.objs.has(key), 'inside the grace the object is still there').toBe(true)
    await admin`UPDATE storage_purge_outbox SET created_at = now() - interval '15 days' WHERE tenant_id = ${t.id} AND kind = 'revision_body'`
    await drainStoragePurgeOutbox(storage, { batch: 500 })
    expect(storage.objs.has(key)).toBe(false)
  }, 60_000)
})

describe('frozen public copies and revision bodies', () => {
  it('does not queue a body the frozen public copy still names', async () => {
    const t = await newTenant('frozen', { days: 10 })
    const key = `revisions/${t.id}/shared`
    await rev(t.id, t.page, 'shared', 100, key) // this row stays behind in `public` as the rollback copy after promotion
    await promoteTenantToNamespace({ id: t.id, slug: t.id, plan: 'business', isolation: 'logical', seatQuantity: null }, admin)
    const schema = namespaceSchema(t.id)
    await admin.unsafe(`INSERT INTO ${schema}.tenant_settings (tenant_id, revision_retention_days) VALUES ($1, 10) ON CONFLICT (tenant_id) DO UPDATE SET revision_retention_days = 10`, [t.id])
    await admin.begin(async (tx) => {
      await tx.unsafe(`SELECT set_config('search_path', '${schema}, public', true)`)
      await tx`SELECT set_config('app.tenant_id', ${t.id}, true)`
      await tx.unsafe(`INSERT INTO ${schema}.revisions (tenant_id, page_id, ydoc_key, title, created_by, created_at) VALUES ($1, $2, $3, 'fresh', 'user:dev-user', now())`, [t.id, t.page, `revisions/${t.id}/fresh`])
    })
    await pruneRetentionEligibleRevisions()
    const left = (await admin.unsafe(`SELECT title FROM ${schema}.revisions WHERE page_id = $1`, [t.page])).map((x) => x.title)
    expect(left).toEqual(['fresh']) // the ns copy of the old row was pruned
    expect(await outboxKeys(t.id), 'its body is still named by the frozen public copy').toEqual([])
  }, 60_000)
})

describe('per-tenant isolation and batching', () => {
  it('one tenant failing does not stop another and is reported', async () => {
    const bad = await newTenant('bad', { days: 10 })
    const good = await newTenant('good', { days: 10 })
    for (const t of [bad, good]) { await rev(t.id, t.page, 'old', 100); await rev(t.id, t.page, 'new', 1) }
    failFor.tenantId = bad.id
    try {
      const r = await pruneRetentionEligibleRevisions()
      expect(r.failedTenantIds).toContain(bad.id)
      expect(r.failedTenantIds).not.toContain(good.id)
    } finally { failFor.tenantId = '' }
    expect(await titles(good.page)).toEqual(['new'])          // the other tenant was still pruned
    expect(await titles(bad.page)).toEqual(['new', 'old'])    // the failing tenant's transaction rolled back whole
  }, 60_000)

  it('deletes across several batches and terminates with batch 0', async () => {
    const t = await newTenant('batch', { days: 10 })
    for (let i = 0; i < 5; i++) await rev(t.id, t.page, `b${i}`, 100 + i)
    await rev(t.id, t.page, 'keep', 1)
    const r = await pruneRetentionEligibleRevisions({ batch: 2 })
    expect(await titles(t.page)).toEqual(['keep'])
    expect(r.deletedRows).toBeGreaterThanOrEqual(5)
    const t2 = await newTenant('zero', { days: 10 })
    await rev(t2.id, t2.page, 'z', 100); await rev(t2.id, t2.page, 'k', 1)
    await pruneRetentionEligibleRevisions({ batch: 0 }) // clamped to 1: would loop forever otherwise
    expect(await titles(t2.page)).toEqual(['k'])
  }, 120_000)
})
