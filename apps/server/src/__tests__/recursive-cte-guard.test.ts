// A parent cycle (from concurrent moves or direct SQL) must not make a recursive CTE run forever.
// Covers the depth bound on every recursive CTE, refusal at the cap, and movePage's per-space lock.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import {
  createPage, movePage, descendantIds, ancestorDepth, subtreeHeight, PAGE_TREE_WALK_CAP, MAX_PAGE_DEPTH,
} from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
let tenant: Tenant
let db: TenantDb
let spaceId: string

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'cte-guard' })
  spaceId = space.id
})
afterAll(async () => {
  // Break the cycles before deleteSpace, which refuses a corrupt tree.
  await db.sql`UPDATE pages SET parent_id = NULL WHERE space_id = ${spaceId} AND title LIKE 'cyc-%'`
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' })
  await db.release()
  await pool.end()
})

const mk = (title: string, parentId: string | null = null) =>
  createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })

// ── behaviour on a real cycle made through direct SQL ────────────────────────────────────────────
describe('corrupt trees are refused and moves are serialized', () => {
  it('returns page_tree_corrupt promptly on a parent cycle', async () => {
    const a = await mk('cyc-A')
    const b = await mk('cyc-B', a.id)
    // Direct SQL, because the API guards would refuse the cycle.
    await db.sql`UPDATE pages SET parent_id = ${b.id} WHERE id = ${a.id}`
    for (const [name, run] of [
      ['ancestorDepth', () => ancestorDepth(db.sql, a.id)],
      ['subtreeHeight', () => subtreeHeight(db.sql, a.id)],
      ['descendantIds', () => descendantIds(db.sql, a.id)],
    ] as const) {
      const err = await run().then(() => null, (e: unknown) => e as { statusCode?: number; code?: string })
      expect(err, `${name} answered normally on a cyclic tree`).not.toBeNull()
      expect(err!.statusCode, `${name} refused with the wrong status`).toBe(500)
      expect(err!.code).toBe('page_tree_corrupt')
    }
  })

  it('a cycle elsewhere does not break the move guard', async () => {
    // The cycle from the previous test is still in this space.
    const p = await mk('healthy-parent')
    const c = await mk('healthy-child', p.id)
    await expect(
      movePage(db, fgaClient, driver, { pageId: p.id, userId: 'dev-user', parentId: c.id, afterId: null }),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('legal full-depth trees stay below the cap', async () => {
    let parent: { id: string } | null = null
    for (let d = 0; d <= MAX_PAGE_DEPTH; d++) parent = await mk(`deep-${d}`, parent?.id ?? null)
    // The deepest legal page is well under the walk cap.
    const depth = await ancestorDepth(db.sql, parent!.id)
    expect(depth).toBe(MAX_PAGE_DEPTH)
    expect(depth).toBeLessThan(PAGE_TREE_WALK_CAP)
  })

  it('movePage waits for the per-space advisory lock', async () => {
    const x = await mk('lock-X')
    const y = await mk('lock-Y')
    const db2 = await acquireTenantDb(tenant)
    let release!: () => void
    let released = false
    let holder: Promise<unknown> = Promise.resolve()
    try {
      const held = new Promise<void>((r) => { release = r })
      // Wait until the lock is held before starting the move. Otherwise its authz check could run
      // ahead of db2's cold connection.
      let acquired!: () => void
      const lockHeld = new Promise<void>((r) => { acquired = r })
      holder = db2.tx(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`page-move:${spaceId}`})::bigint)`
        acquired()
        await held // keep the transaction and lock open until released
      })
      await lockHeld
      let settled = false
      const move = movePage(db, fgaClient, driver, { pageId: y.id, userId: 'dev-user', parentId: x.id, afterId: null })
        .finally(() => { settled = true })
      await new Promise((r) => setTimeout(r, 300))
      // The move cannot complete while the lock is held elsewhere.
      expect(settled, 'movePage completed while the per-space lock was held').toBe(false)
      release(); released = true
      await holder
      await move // completes once the lock is released
      expect(settled).toBe(true)
    } finally {
      // Release on every exit, or a failure here would block later moves and afterAll.
      if (!released) { release(); await holder.catch(() => {}) }
      await db2.release()
    }
  })

  it('opposite concurrent moves cannot create a cycle', async () => {
    const a = await mk('race-A')
    const b = await mk('race-B')
    const db2 = await acquireTenantDb(tenant)
    try {
      const [ra, rb] = await Promise.allSettled([
        movePage(db, fgaClient, driver, { pageId: a.id, userId: 'dev-user', parentId: b.id, afterId: null }),
        movePage(db2, fgaClient, driver, { pageId: b.id, userId: 'dev-user', parentId: a.id, afterId: null }),
      ])
      // The second move sees the first commit and refuses to nest under its own descendant.
      expect([ra.status, rb.status].filter((s) => s === 'rejected').length).toBe(1)
      // The family is still a tree.
      await expect(ancestorDepth(db.sql, a.id)).resolves.toBeGreaterThanOrEqual(0)
      await expect(ancestorDepth(db.sql, b.id)).resolves.toBeGreaterThanOrEqual(0)
    } finally {
      await db2.release()
    }
  })
})
