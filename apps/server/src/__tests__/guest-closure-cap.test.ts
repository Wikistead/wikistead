// A small `cap` override keeps the fixtures cheap.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, listPagesGuestBounded, listBranch } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

// Delegates every call to the real FGA client while counting checked ids and reads, so a test can
// assert that cost stays proportional to `cap` as the space grows.
function countingFga(real: OpenFgaClient): { fga: OpenFgaClient; checkedIds: () => number; readCalls: () => number } {
  // A Proxy is needed because the SDK client's methods live on its prototype. `{...real}` would drop them.
  let checked = 0, reads = 0
  const fga = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'batchCheck') {
        return (...args: Parameters<OpenFgaClient['batchCheck']>) => {
          checked += args[0]?.checks?.length ?? 0
          return target.batchCheck(...args)
        }
      }
      if (prop === 'read') {
        return (...args: Parameters<OpenFgaClient['read']>) => {
          reads += 1
          return target.read(...args)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { fga, checkedIds: () => checked, readCalls: () => reads }
}

const driver = new LogicalSearchDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// The placeholder walk's suspended state is a Valkey pointer.
const valkey = new IORedis(TEST_VALKEY_URL)
const STAMP = Date.now().toString(36)
const LINK = `gclosure-${STAMP}`

let tenant: Tenant, db: TenantDb
let space: string
const ids: Record<string, string> = {}

async function makePage(title: string, parentId: string | null, visible: boolean) {
  const id = (await createPage(db, fgaClient, driver, {
    tenantId: tenant.id, spaceId: space, userId: 'dev-user', title, parentId,
  })).id
  await admin`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${id}`
  if (visible) {
    await writeTuples(fgaClient, [{ user: `space:${space}`, relation: 'space', object: `page:${id}` }])
  }
  ids[title] = id
  return id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  space = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `gclosure-${STAMP}`,
  })).id
  await writeTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'viewer', object: `space:${space}` }])

  // Tree shape (DFS pre-order): root1, root1-child1, root1-child2, root2(invisible child C), root3
  const root1 = await makePage('root1', null, true)
  await makePage('root1-child1', root1, true)
  await makePage('root1-child2', root1, true)
  const root2 = await makePage('root2', null, true)
  await makePage('root2-child-invisible', root2, false) // not granted `space`: invisible to the guest
  await makePage('root3', null, true)

  // root4 has four children with only the last visible, beyond `listBranch`'s CHEVRON_PROBE_CAP (3).
  // Recursion gated on the `hasChildren` display hint would miss it and report `truncated: false`.
  const root4 = await makePage('root4', null, true)
  await makePage('root4-child-invisible-1', root4, false)
  await makePage('root4-child-invisible-2', root4, false)
  await makePage('root4-child-invisible-3', root4, false)
  await makePage('root4-child-VISIBLE-4th', root4, true)
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: `share_link:${LINK}`, relation: 'viewer', object: `space:${space}` }]).catch(() => {})
  await admin`DELETE FROM pages WHERE space_id = ${space}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId: space, userId: 'dev-user' }).catch(() => {})
  await db.release(); await pool.end({ timeout: 5 }); await admin.end()
  valkey.disconnect()
}, 300_000)

const subject = `share_link:${LINK}`
const ctx = { current_time: new Date().toISOString() }

describe('closure-bounded guest tree', () => {
  it('returns every visible page and truncates none under the cap', async () => {
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 50 })
    expect(out.truncated).toBe(false)
    expect(out.pages.map((p) => p.title)).toEqual([
      'root1', 'root1-child1', 'root1-child2', 'root2', 'root3', 'root4', 'root4-child-VISIBLE-4th',
    ])
  })

  it("orders results DFS pre-order, so a root's subtree precedes the next root", async () => {
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 50 })
    const order = out.pages.map((p) => p.title)
    expect(order.indexOf('root1-child2'), 'root1 subtree finishes before root2 starts')
      .toBeLessThan(order.indexOf('root2'))
  })

  it('an invisible child never appears and does not consume closure budget', async () => {
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 50 })
    expect(out.pages.some((p) => p.title === 'root2-child-invisible')).toBe(false)
    // Invisible children under root2 and root4 must not consume a slot.
    expect(out.pages).toHaveLength(7)
  })

  it('is not truncated at exactly the cap', async () => {
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 7 })
    expect(out.pages).toHaveLength(7)
    expect(out.truncated, 'no visible page exists past the 7th').toBe(false)
  })

  it('a visible 4th child beyond the CHEVRON_PROBE_CAP is not dropped', async () => {
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 50 })
    expect(out.pages.some((p) => p.title === 'root4-child-VISIBLE-4th'), 'the 4th (visible) child was silently dropped').toBe(true)
    expect(out.truncated, 'nothing was cut for budget reasons').toBe(false)
  })

  it('truncates one past the cap and keeps the ancestor-inclusion invariant', async () => {
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 3 })
    expect(out.truncated).toBe(true)
    expect(out.pages.map((p) => p.title)).toEqual(['root1', 'root1-child1', 'root1-child2'])
    const byId = new Map(out.pages.map((p) => [p.id, p]))
    for (const p of out.pages) {
      if (p.parentId != null) expect(byId.has(p.parentId), `${p.title}'s parent is in the same response`).toBe(true)
    }
  })

  it('truncation mid-subtree still emits the ancestors that were already found', async () => {
    // cap=1 stops right after root1, before any of its children are pushed.
    const out = await listPagesGuestBounded(valkey, db, fgaClient, { spaceId: space, tenantId: tenant.id, subject, context: ctx, cap: 1 })
    expect(out.truncated).toBe(true)
    expect(out.pages.map((p) => p.title)).toEqual(['root1'])
  })
})

// Count checks and reads too, not only the returned shape.
describe('the FGA cost is bounded by cap, not by space size', () => {
  const driver2 = new LogicalSearchDriver()
  const STAMP2 = `${Date.now().toString(36)}z`
  const LINK2 = `gclosurecost-${STAMP2}`
  let tenant2: Tenant, db2: TenantDb, space2: string, privatePageId: string
  const CAP = 5
  const AFTER_CAP_SIBLINGS = 40 // never reached: cap runs out inside the first root

  beforeAll(async () => {
    tenant2 = (await new TenantRegistry(pool).findBySlug('dev'))!
    db2 = await acquireTenantDb(tenant2)
    space2 = (await createSpace(db2, fgaClient, {
      tenantId: tenant2.id, userId: 'dev-user', plan: tenant2.plan, name: `gclosurecost-${STAMP2}`,
    })).id
    await writeTuples(fgaClient, [{ user: `share_link:${LINK2}`, relation: 'viewer', object: `space:${space2}` }])
    const visible = async (title: string, parentId: string | null) => {
      const id = (await createPage(db2, fgaClient, driver2, {
        tenantId: tenant2.id, spaceId: space2, userId: 'dev-user', title, parentId,
      })).id
      await pool`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${id}`
      await writeTuples(fgaClient, [{ user: `space:${space2}`, relation: 'space', object: `page:${id}` }])
      return id
    }
    // firstRoot alone has CAP+1 visible children, so secondRoot's branch is never fetched.
    const firstRoot = await visible('firstRoot', null)
    for (let i = 0; i < CAP + 1; i++) await visible(`firstRoot-child-${i}`, firstRoot)
    const secondRoot = await visible('secondRoot', null)
    for (let i = 0; i < AFTER_CAP_SIBLINGS; i++) await visible(`secondRoot-child-${i}`, secondRoot)
    // A private sibling among the visible children. The guest must not receive its id or title.
    privatePageId = (await createPage(db2, fgaClient, driver2, {
      tenantId: tenant2.id, spaceId: space2, userId: 'dev-user', title: 'firstRoot-child-PRIVATE', parentId: firstRoot,
    })).id
    await pool`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${privatePageId}`
    // Both wildcard markers, as in `setPagePrivate`: a wildcard only matches subjects of its own type,
    // so `user:*` alone leaves the page visible to a share_link guest.
    await writeTuples(fgaClient, [
      { user: `space:${space2}`, relation: 'space', object: `page:${privatePageId}` },
      { user: 'user:*', relation: 'private', object: `page:${privatePageId}` },
      { user: 'share_link:*', relation: 'private', object: `page:${privatePageId}` },
    ])
  }, 300_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, [{ user: `share_link:${LINK2}`, relation: 'viewer', object: `space:${space2}` }]).catch(() => {})
    await pool`DELETE FROM pages WHERE space_id = ${space2}`.catch(() => {})
    await deleteSpace(db2, fgaClient, driver2, { tenantId: tenant2.id, spaceId: space2, userId: 'dev-user' }).catch(() => {})
    await db2.release()
  }, 300_000)

  it('view checks and badge reads stay near cap, far below the 42 visible pages', async () => {
    const { fga, checkedIds, readCalls } = countingFga(fgaClient)
    const out = await listPagesGuestBounded(valkey, db2, fga, {
      spaceId: space2, tenantId: tenant2.id, subject: `share_link:${LINK2}`, context: { current_time: new Date().toISOString() }, cap: CAP,
    })
    expect(out.truncated, 'the budget really was exhausted inside firstRoot').toBe(true)
    expect(out.pages).toHaveLength(CAP)
    expect(out.pages.some((p) => p.title.startsWith('secondRoot')), 'secondRoot is never reached').toBe(false)
    // Each `listBranch` call checks its whole branch, and the `view` pre-pass costs about 3 checks per
    // candidate. The bound still scales with the branches visited, independent of the 42 visible pages.
    expect(checkedIds(), `only ${checkedIds()} ids checked`).toBeLessThan(3 * (CAP + 15))
    expect(readCalls(), `only ${readCalls()} badge reads`).toBeLessThanOrEqual(CAP + 10)
  })

  // Scans the whole response so a leak of any id outside the visible set is caught.
  it('never puts the private sibling in the guest response, even when truncated', async () => {
    const out = await listPagesGuestBounded(valkey, db2, fgaClient, {
      spaceId: space2, tenantId: tenant2.id, subject: `share_link:${LINK2}`, context: { current_time: new Date().toISOString() }, cap: 100,
    })
    // Count first, so the negative checks below cannot pass on a short result:
    // firstRoot(1) + children(6) + secondRoot(1) + children(40) = 48, excluding the private sibling.
    expect(out.pages.length, 'all 48 visible pages are returned').toBe(48)
    const placeholderPages = out.placeholders.flatMap((node) => node.pages)
    const allIds = [...out.pages.map((p) => p.id), ...placeholderPages.map((p) => p.id as string)]
    const allTitles = [...out.pages.map((p) => p.title), ...placeholderPages.map((p) => p.title as string)]
    expect(allIds, 'full-body scan of every returned id (branch and anchored rows)').not.toContain(privatePageId)
    expect(allTitles, 'full-body scan of every returned title (branch and anchored rows)').not.toContain('firstRoot-child-PRIVATE')
  }, 30_000) // walks all 48 pages with a view check each, which takes over 5 s on a CI runner
})

// A visible page under an invisible ancestor cannot be reached by descending from visible parents.
// `resolveTreePlaceholders` finds it so that `GuestSidebar`'s `buildTree` never orphans it.
describe('a visible page behind an invisible ancestor is still found', () => {
  const driver3 = new LogicalSearchDriver()
  const STAMP3 = `${Date.now().toString(36)}y`
  const LINK3 = `gclosureph-${STAMP3}`
  let tenant3: Tenant, db3: TenantDb, space3: string
  const ids3: Record<string, string> = {}

  async function page3(title: string, parentId: string | null, visible: boolean) {
    const id = (await createPage(db3, fgaClient, driver3, {
      tenantId: tenant3.id, spaceId: space3, userId: 'dev-user', title, parentId,
    })).id
    await pool`UPDATE pages SET published_md = 'b', published_at = now() WHERE id = ${id}`
    if (visible) await writeTuples(fgaClient, [{ user: `space:${space3}`, relation: 'space', object: `page:${id}` }])
    ids3[title] = id
    return id
  }

  beforeAll(async () => {
    tenant3 = (await new TenantRegistry(pool).findBySlug('dev'))!
    db3 = await acquireTenantDb(tenant3)
    space3 = (await createSpace(db3, fgaClient, {
      tenantId: tenant3.id, userId: 'dev-user', plan: tenant3.plan, name: `gclosureph-${STAMP3}`,
    })).id
    await writeTuples(fgaClient, [{ user: `share_link:${LINK3}`, relation: 'viewer', object: `space:${space3}` }])

    // An invisible root (never granted `space`) whose only child is visible.
    const draftRoot = await page3('draftRoot', null, false)
    await page3('draftRoot-child-VISIBLE', draftRoot, true)

    // Two invisible layers, then a visible grandchild with a visible child. The child is expected from
    // the normal walk (`listBranch`).
    const deepA = await page3('deepA-invisible', null, false)
    const deepB = await page3('deepB-invisible', deepA, false)
    const deepC = await page3('deepC-VISIBLE', deepB, true)
    await page3('deepC-child-VISIBLE', deepC, true)

    // An ordinary visible root for comparison.
    await page3('normalRoot', null, true)
  }, 300_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, [{ user: `share_link:${LINK3}`, relation: 'viewer', object: `space:${space3}` }]).catch(() => {})
    await pool`DELETE FROM pages WHERE space_id = ${space3}`.catch(() => {})
    await deleteSpace(db3, fgaClient, driver3, { tenantId: tenant3.id, spaceId: space3, userId: 'dev-user' }).catch(() => {})
    await db3.release()
  }, 300_000)

  const subject3 = `share_link:${LINK3}`
  const ctx3 = { current_time: new Date().toISOString() }

  // The surfaced page keeps its depth: it arrives under an unnamed `PlaceholderNode` anchor rather
  // than in the root list among the space's real roots.
  it('a visible child of an invisible root arrives anchored, not in the root list', async () => {
    const out = await listPagesGuestBounded(valkey, db3, fgaClient, { spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 50 })
    expect(out.pages.some((p) => p.title === 'draftRoot-child-VISIBLE'), 'never a top-level row').toBe(false)
    const anchor = out.placeholders.find((ph) => ph.pages.some((p) => p.title === 'draftRoot-child-VISIBLE'))
    expect(anchor, 'the page must appear under an anchor').toBeTruthy()
    // The anchor is placed by the nearest visible ancestor, here the space root.
    expect(anchor!.under).toBeNull()
    expect(anchor!.parentToken).toBeNull()
    // Never the real parent id, which is the invisible page's id.
    expect((anchor!.pages.find((p) => p.title === 'draftRoot-child-VISIBLE') as { parentId?: unknown }).parentId).toBeNull()
  })

  it('an anchor carries no field of the invisible page it stands for', async () => {
    const out = await listPagesGuestBounded(valkey, db3, fgaClient, { spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 50 })
    for (const ph of out.placeholders) {
      expect(Object.keys(ph).sort(), 'the anchor is a token, a placement and its pages only')
        .toEqual(['pages', 'parentToken', 'token', 'under'])
    }
    // Check the whole response: the id must not appear in any field.
    const wire = JSON.stringify(out)
    const rows = [...out.pages, ...out.placeholders.flatMap((ph) => ph.pages)]
    for (const title of ['draftRoot', 'deepA-invisible', 'deepB-invisible']) {
      expect(wire.includes(ids3[title]!), `${title}'s id must not reach the wire`).toBe(false)
      // Exact title match: 'draftRoot' is a prefix of 'draftRoot-child-VISIBLE'.
      expect(rows.some((p) => p.title === title), `${title}'s title must not reach the wire`).toBe(false)
    }
  })

  it('a two-layer invisible chain nests as two anchors, and the page keeps its child', async () => {
    const out = await listPagesGuestBounded(valkey, db3, fgaClient, { spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 50 })
    const inner = out.placeholders.find((ph) => ph.pages.some((p) => p.title === 'deepC-VISIBLE'))
    expect(inner, 'the grandchild must be found').toBeTruthy()
    // Two invisible layers give two nested anchors, so the depth shown matches the real depth.
    expect(inner!.parentToken, 'the inner anchor hangs off the outer one').toBeTruthy()
    const outer = out.placeholders.find((ph) => ph.token === inner!.parentToken)
    expect(outer, 'the outer anchor rides the same response').toBeTruthy()
    expect(outer!.under, 'the outer anchor sits at the space root').toBeNull()
    expect(outer!.pages, 'the outer anchor holds no pages directly').toHaveLength(0)
    // Only the first hop out of invisible pages needs an anchor. Its child is an ordinary row.
    const grandchild = out.pages.find((p) => p.title === 'deepC-child-VISIBLE')
    expect(grandchild, 'the surfaced page re-enters the normal walk for its own children').toBeTruthy()
    expect(grandchild!.parentId).toBe(inner!.pages.find((p) => p.title === 'deepC-VISIBLE')!.id)
  })

  it('the cap counts pages surfaced under an anchor, not only top-level rows', async () => {
    // One ordinary visible root and three pages behind anchors: anchored rows must count toward cap.
    const out = await listPagesGuestBounded(valkey, db3, fgaClient, { spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 2 })
    const shown = out.pages.length + out.placeholders.reduce((n, ph) => n + ph.pages.length, 0)
    expect(shown, 'exactly the cap, counting anchored rows').toBe(2)
    expect(out.truncated, 'and it says so').toBe(true)
  })

  it('an anchor that ends up anchoring nothing is never emitted', async () => {
    // The cap can cut a chain's pages after its anchors were made, and an empty anchor must not be sent.
    for (const cap of [1, 2, 3, 50]) {
      const out = await listPagesGuestBounded(valkey, db3, fgaClient, { spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap })
      for (const ph of out.placeholders) {
        const anchorsSomething = ph.pages.length > 0 || out.placeholders.some((x) => x.parentToken === ph.token)
        expect(anchorsSomething, `cap=${cap}: an empty anchor reached the wire`).toBe(true)
      }
    }
  })

  it('an ordinary visible root is unaffected', async () => {
    const out = await listPagesGuestBounded(valkey, db3, fgaClient, { spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 50 })
    expect(out.pages.some((p) => p.title === 'normalRoot')).toBe(true)
    expect(out.placeholders.some((ph) => ph.pages.some((p) => p.title === 'normalRoot')),
      'a normally-parented page is never anchored').toBe(false)
  })

  it('a placeholder budget too small for a deep chain reports truncation', async () => {
    // budget=1 examines only one of the two root-level invisible seeds, so the result is incomplete.
    const out = await listPagesGuestBounded(valkey, db3, fgaClient, {
      spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 50, placeholderBudget: 1,
    })
    expect(out.truncated, 'the placeholder budget ran out').toBe(true)
  })

  it('view checks are bounded by the placeholder budget, not by invisible chain depth', async () => {
    const { fga, checkedIds } = countingFga(fgaClient)
    const out = await listPagesGuestBounded(valkey, db3, fga, {
      spaceId: space3, tenantId: tenant3.id, subject: subject3, context: ctx3, cap: 50, placeholderBudget: 50,
    })
    expect(out.truncated).toBe(false)
    // Only a few small branches are walked, at up to 3-4 checks per candidate.
    expect(checkedIds(), `only ${checkedIds()} ids checked`).toBeLessThan(40)
  })

  // `/pages/branch` returns this value straight to clients, so invisible children are reported only
  // through `onInvisible`. Check the runtime keys, which the type cannot guarantee.

  it('listBranch never puts the invisible complement on its own return value', async () => {
    let fired = false
    const result = await listBranch(db3, fgaClient, {
      spaceId: space3, parentId: null, subject: subject3, context: ctx3,
      onInvisible: (ids) => { fired = ids.length > 0 },
    })
    expect(fired, 'the fixture root has an invisible child (deepA-invisible), which the callback reports').toBe(true)
    expect(Object.keys(result).sort()).toEqual(['nextCursor', 'pages', 'restarted'])
  })
})
