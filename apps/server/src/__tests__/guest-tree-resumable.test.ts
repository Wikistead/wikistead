// Resuming the guest closure walk (`listPagesGuestBounded`) from `nextCursor` after it hits its cap
// or placeholder budget, without re-reporting pages the first call already returned.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, listPagesGuestBounded } from '../routes/pages.js'
import { deletePlaceholderStatePointer } from '../routes/tree-placeholders-pointer.js'
import { decodePlaceholderCursor, type PlaceholderCursorScope } from '../routes/tree-placeholders-cursor.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// The placeholder walk's suspended state is a Valkey pointer.
const valkey = new IORedis(TEST_VALKEY_URL)
const STAMP = Date.now().toString(36)
const LINK = `gtresume-${STAMP}`

let tenant: Tenant
let db: TenantDb
let spaceId: string
const made: string[] = []
const subject = `share_link:${LINK}`
const ctx = { current_time: new Date().toISOString() }

async function visiblePage(title: string, parentId: string | null): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
  made.unshift(p.id)
  await admin`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${p.id}`
  await writeTuples(fgaClient, [{ user: `space:${spaceId}`, relation: 'space', object: `page:${p.id}` }])
  return p.id
}

// No `space` grant, so the guest sees a placeholder anchor instead of the page.
async function invisiblePage(title: string, parentId: string | null): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
  made.unshift(p.id)
  await admin`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${p.id}`
  return p.id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `gtresume-${STAMP}` })
  spaceId = space.id
  await writeTuples(fgaClient, [{ user: subject, relation: 'viewer', object: `space:${spaceId}` }])
}, 300_000)

afterAll(async () => {
  for (const id of made) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
  await admin.end()
  valkey.disconnect()
}, 300_000)

describe('guest closure walk over the children path', () => {
  it('resumes from the cursor and returns the remaining roots without overlap', async () => {
    const roots: string[] = []
    for (let i = 0; i < 5; i++) roots.push(await visiblePage(`gtresume-root${i}-${STAMP}`, null))

    const call1 = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId, tenantId: tenant.id, subject, context: ctx, cap: 2 })
    expect(call1.truncated, 'cap 2 of 5 roots must truncate').toBe(true)
    expect(call1.nextCursor, 'a truncated call must hand back a cursor').toBeTruthy()
    expect(call1.pages).toHaveLength(2)
    const foundInCall1 = new Set(call1.pages.map((p) => p.id))

    const call2 = await listPagesGuestBounded(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, subject, context: ctx, cap: 50, cursor: call1.nextCursor,
    })
    const foundInCall2 = new Set(call2.pages.map((p) => p.id))
    for (const id of foundInCall1) {
      expect(foundInCall2.has(id), `call 2 re-reported ${id}`).toBe(false)
    }
    const union = new Set([...foundInCall1, ...foundInCall2])
    for (const r of roots) expect(union.has(r), `${r} not found by either call`).toBe(true)
    expect(union.size, 'union is exactly the 5 roots').toBe(5)
    expect(call2.truncated, 'call 2 fits within its cap').toBe(false)
    expect(call2.nextCursor).toBeUndefined()
  }, 300_000)
})

describe('guest closure walk with placeholder anchors', () => {
  it('resolves each anchor once when the placeholder budget spans two calls', async () => {
    // Two invisible roots, each hiding a child shared directly with the link. A large `cap` with a
    // small `placeholderBudget` makes the split happen inside `resolveGuestPlaceholders`.
    const p0 = await invisiblePage(`gtresume-anc0-${STAMP}`, null)
    const c0 = await invisiblePage(`gtresume-anc0-child-${STAMP}`, p0)
    const p1 = await invisiblePage(`gtresume-anc1-${STAMP}`, null)
    const c1 = await invisiblePage(`gtresume-anc1-child-${STAMP}`, p1)
    await writeTuples(fgaClient, [
      { user: subject, relation: 'view_direct', object: `page:${c0}` },
      { user: subject, relation: 'view_direct', object: `page:${c1}` },
    ])

    // `descendAll` charges one unit per examined node plus one per view check, so a budget of 2
    // covers one parent-and-child pair.
    const call1 = await listPagesGuestBounded(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, subject, context: ctx, cap: 50, placeholderBudget: 2,
    })
    expect(call1.truncated, 'a spent placeholder budget reports truncation').toBe(true)
    expect(call1.nextCursor).toBeTruthy()
    // Anchored children are in `placeholders[].pages`. The top-level `pages` holds only directly visible pages.
    const foundInCall1 = new Set(call1.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(foundInCall1.size, 'call 1 resolved exactly one of the two anchors').toBe(1)

    const call2 = await listPagesGuestBounded(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, subject, context: ctx, cap: 50, placeholderBudget: 200, cursor: call1.nextCursor,
    })
    const foundInCall2 = new Set(call2.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    for (const id of foundInCall1) {
      expect(foundInCall2.has(id), `call 2 re-resolved ${id}`).toBe(false)
    }
    const union = new Set([...foundInCall1, ...foundInCall2])
    expect(union.has(c0) && union.has(c1), 'both anchors resolved across the two calls').toBe(true)
    expect(call2.truncated).toBe(false)
  }, 300_000)
})

describe('guest closure walk across a revocation between calls', () => {
  it('drops a page whose grant was revoked between the two calls', async () => {
    // Own space: cap:1 must stop right after the first root, which leftover pages from the other
    // tests would make unpredictable.
    const link2 = `${LINK}-b3`
    const subject2 = `share_link:${link2}`
    const space2 = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `gtresume-b3-${STAMP}` })
    await writeTuples(fgaClient, [{ user: subject2, relation: 'viewer', object: `space:${space2.id}` }])
    const mk = async (title: string) => {
      const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId: space2.id, userId: 'dev-user', title, parentId: null })
      made.unshift(p.id)
      await admin`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${p.id}`
      await writeTuples(fgaClient, [{ user: `space:${space2.id}`, relation: 'space', object: `page:${p.id}` }])
      return p.id
    }
    try {
      const a = await mk(`gtresume-stale-a-${STAMP}`)
      const b = await mk(`gtresume-stale-b-${STAMP}`)
      const c = await mk(`gtresume-stale-c-${STAMP}`)

      // cap:1 stops after `a`, leaving `b` as a pending 'reveal' item in the cursor.
      const call1 = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space2.id, tenantId: tenant.id, subject: subject2, context: ctx, cap: 1 })
      expect(call1.pages.map((p) => p.id)).toEqual([a])
      expect(call1.nextCursor).toBeTruthy()

      // Revoke `b` between the calls. Visibility must be rechecked when a pending item is revealed.
      // Note: without that recheck, `listBranch`'s 404 on `b` makes the walk throw, so this test
      // covers "no error on mid-walk revocation" more than "no disclosure".
      await deleteTuples(fgaClient, [{ user: `space:${space2.id}`, relation: 'space', object: `page:${b}` }])

      const call2 = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space2.id, tenantId: tenant.id, subject: subject2, context: ctx, cap: 50, cursor: call1.nextCursor })
      const ids = new Set(call2.pages.map((p) => p.id))
      expect(ids.has(b), 'revoked page replayed from the cursor').toBe(false)
      expect(ids.has(c), 'still-visible page is returned').toBe(true)
    } finally {
      await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: space2.id, userId: 'dev-user' }).catch(() => {})
    }
  }, 300_000)
})

describe('guest closure walk with an invalid cursor', () => {
  it('treats a garbage cursor like no cursor', async () => {
    const solo = await visiblePage(`gtresume-restart-${STAMP}`, null)

    const result = await listPagesGuestBounded(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, subject, context: ctx, cap: 50, cursor: 'garbage-not-a-real-cursor',
    })
    expect(result.pages.some((p) => p.id === solo), 'walk restarts from the top').toBe(true)
  }, 300_000)
})

// A lost `item.phCursor` must not re-enter the first-encounter branch: that branch pushes every
// visible child as a new 'reveal' item, and the walk has no cross-call dedup, so children already
// reported would be returned again. Recovery is a discovery-only re-walk.
describe('guest closure walk with a lost placeholder pointer', () => {
  it('recovers in the same response without duplicate reveals', async () => {
    // Same shape as the anchor test above: both invisible roots are seeded in one
    // `resolveGuestPlaceholders` call, so the `childrenDone` item's parent is the root (null).
    const p0 = await invisiblePage(`gtresume-lost-p0-${STAMP}`, null)
    const c0 = await invisiblePage(`gtresume-lost-c0-${STAMP}`, p0)
    const p1 = await invisiblePage(`gtresume-lost-p1-${STAMP}`, null)
    const c1 = await invisiblePage(`gtresume-lost-c1-${STAMP}`, p1)
    // A visible sibling root, to check that recovery does not restart the whole walk.
    const siblingRoot = await visiblePage(`gtresume-lost-sibling-${STAMP}`, null)
    await writeTuples(fgaClient, [
      { user: subject, relation: 'view_direct', object: `page:${c0}` },
      { user: subject, relation: 'view_direct', object: `page:${c1}` },
    ])

    // A budget of 2 resolves exactly one of the two anchors.
    const call1 = await listPagesGuestBounded(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, subject, context: ctx, cap: 50, placeholderBudget: 2,
    })
    expect(call1.truncated, 'a spent placeholder budget reports truncation').toBe(true)
    expect(call1.nextCursor, 'truncated call returns a cursor').toBeTruthy()
    const call1Found = new Set(call1.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(call1Found.size, 'call 1 resolved exactly one of the two anchors').toBe(1)

    // Decode the outer cursor to find the nested phCursor and delete its Valkey record.
    const outerScope: PlaceholderCursorScope = { tenantId: tenant.id, subject, spaceId, branchParentId: null }
    const outerState = decodePlaceholderCursor<{ pending: { kind: string; phCursor?: string }[] }>(call1.nextCursor, outerScope)
    const phToken = outerState?.pending.find((i) => i.phCursor)?.phCursor
    expect(phToken, 'outer cursor has a nested phCursor').toBeTruthy()
    await deletePlaceholderStatePointer(valkey, phToken!)

    const call2 = await listPagesGuestBounded(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, subject, context: ctx, cap: 50, placeholderBudget: 200, cursor: call1.nextCursor,
    })
    // Recovery returns normally and both anchors' children are found across the two calls.
    const call2Found = new Set(call2.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(call2Found.has(c0) || call1Found.has(c0), 'the first anchor\'s child is found by one of the two calls').toBe(true)
    expect(call2Found.has(c1) || call1Found.has(c1), 'the second anchor\'s child is found by one of the two calls').toBe(true)
    const call2PageIds = new Set(call2.pages.map((p) => p.id))
    expect(call2PageIds.has(siblingRoot), 'sibling root is found').toBe(true)
    // The 'reveal' handler does not dedupe ids, so a re-pushed reveal shows up as a duplicate entry.
    const siblingOccurrences = [...call1.pages, ...call2.pages].filter((p) => p.id === siblingRoot).length;
    expect(siblingOccurrences, 'sibling root revealed once across both calls').toBe(1)
    const call2PlaceholderIds = call2.placeholders.flatMap((n) => n.pages.map((p) => p.id as string))
    expect(call2PlaceholderIds.length, 'no duplicate page ids in call 2 placeholders').toBe(new Set(call2PlaceholderIds).size)
  }, 300_000)
})
