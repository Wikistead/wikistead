// A placeholder walk that runs out of budget returns `placeholderCursor`, and a follow-up call with it
// continues the same walk without re-examining or re-reporting anything. Walk internals are covered
// in tree-placeholders.test.ts.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, runInAuthzScope } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, setPagePrivate, branchPlaceholders } from '../routes/pages.js'
import { resolveTreePlaceholders } from '../routes/tree-placeholders.js'
import { encodePlaceholderCursor, decodePlaceholderCursor, type PlaceholderCursorScope } from '../routes/tree-placeholders-cursor.js'
import { deletePlaceholderStatePointer } from '../routes/tree-placeholders-pointer.js'
import { groupGrantee } from '../auth/group-sync.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// The placeholder walk's suspended state is a Valkey pointer.
const valkey = new IORedis(TEST_VALKEY_URL)
const STAMP = Date.now().toString(36)

/** Unwraps a resolver result. Calls here use no cursor or a freshly minted one, so status is 'ok'. */
function expectOk<T extends { status: string }>(r: T): Extract<T, { status: 'ok' }> {
  if (r.status !== 'ok') throw new Error(`expected status 'ok', got ${JSON.stringify(r)}`)
  return r as Extract<T, { status: 'ok' }>
}

let tenant: Tenant
let db: TenantDb
let spaceId: string
const made: string[] = []
const READER = `user:zzresume-reader-${STAMP}`
const GROUP = `zzresume-group-${STAMP}`

async function page(title: string, parentId: string | null, opts: { publish?: boolean } = {}): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
  made.unshift(p.id)
  if (opts.publish !== false) {
    await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: 'user:dev-user', createdBy: 'user:dev-user' })
  }
  return p.id
}

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: `phresume-${STAMP}` })
  spaceId = space.id
  await writeTuples(fgaClient, [
    { user: READER, relation: 'member', object: `tenant:${tenant.id}` },
    { user: READER, relation: 'viewer', object: `space:${spaceId}` },
    // The group membership exists in FGA, so `descend`'s check succeeds, while `groups: []` keeps
    // grantsPath (path 1) from seeing it.
    { user: READER, relation: 'member', object: `group:${groupGrantee(tenant.id, GROUP).slice('group:'.length).replace('#member', '')}` },
  ]).catch(() => {})
}, 300_000)

afterAll(async () => {
  for (const id of made) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end({ timeout: 5 })
  await admin.end()
  valkey.disconnect()
}, 300_000)

describe('path 2 (descend) resumes without repeating work', () => {
  it('a second call with the cursor finds the remaining chains with no overlap', async () => {
    // Four invisible (draft) parents at the root, each hiding one child granted to the user's group.
    const seeds: string[] = []
    const children: string[] = []
    for (let i = 0; i < 4; i++) {
      const parent = await page(`phresume-p${i}-${STAMP}`, null, { publish: false })
      const child = await page(`phresume-c${i}-${STAMP}`, parent)
      await writeTuples(fgaClient, [{ user: groupGrantee(tenant.id, GROUP), relation: 'view_direct', object: `page:${child}` }])
      seeds.push(parent)
      children.push(child)
    }

    // `descendAll` charges 1 per node examined plus 1 per row checked, so a budget of 2 covers one
    // parent and its child.
    const call1 = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: seeds, toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 2 },
    }))
    expect(call1.placeholderCursor, 'expected a cursor with budget 2').toBeTruthy()
    const foundInCall1 = new Set(call1.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(foundInCall1.size, 'call 1 should find some chains').toBeGreaterThan(0)
    expect(foundInCall1.size).toBeLessThan(4)

    const call2 = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: seeds, toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 200 }, cursor: call1.placeholderCursor,
    }))
    const foundInCall2 = new Set(call2.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))

    for (const id of foundInCall1) {
      expect(foundInCall2.has(id), `call 2 must not re-report ${id}; call 1 already did`).toBe(false)
    }
    const union = new Set([...foundInCall1, ...foundInCall2])
    for (const c of children) expect(union.has(c), `${c} must be found by one of the two calls`).toBe(true)
    expect(call2.placeholderCursor, 'call 2 should finish').toBeUndefined()
  }, 300_000)
})

describe('path 1 (grantsPath) resumes and still runs before path 2', () => {
  it('resolves each candidate once across two calls before starting path 2', async () => {
    // Two root-level invisible pages granted directly (path 1), plus a separate path 2 seed (draft
    // parent, group-granted child) that must not be touched until path 1 is done. Two candidates are
    // needed for the candidate loop to split across calls.
    const b0 = await page(`phresume-anc-mid-${STAMP}`, null)
    const grantedChild = await page(`phresume-anc-child-${STAMP}`, b0)
    const b1 = await page(`phresume-anc-mid2-${STAMP}`, null)
    const grantedChild2 = await page(`phresume-anc-child2-${STAMP}`, b1)
    // Make both parents private (the marker cascades) and grant each child directly, so the parents
    // are invisible and the children visible.
    await setPagePrivate(db, fgaClient, driver, { pageId: b0, tenantId: tenant.id, userId: 'dev-user' })
    await setPagePrivate(db, fgaClient, driver, { pageId: b1, tenantId: tenant.id, userId: 'dev-user' })
    await writeTuples(fgaClient, [
      { user: READER, relation: 'view_direct', object: `page:${grantedChild}` },
      { user: READER, relation: 'view_direct', object: `page:${grantedChild2}` },
    ])

    const path2Parent = await page(`phresume-p2-${STAMP}`, null, { publish: false })
    const path2Child = await page(`phresume-p2-child-${STAMP}`, path2Parent)
    await writeTuples(fgaClient, [{ user: groupGrantee(tenant.id, GROUP), relation: 'view_direct', object: `page:${path2Child}` }])

    // Enough budget for the grant read and one candidate (1 to query, 2 for its two-row ancestor
    // chain), too little for the second, so call 1 stops inside path 1.
    const call1 = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: [path2Parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 4 },
    }))
    expect(call1.placeholderCursor, 'expected a cursor with budget 4').toBeTruthy()
    const call1Found = new Set(call1.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(call1Found.size, 'call 1 should resolve one candidate').toBe(1)
    expect(call1Found.has(path2Child), 'path 2 must not have been touched while path 1 is still pending').toBe(false)

    const call2 = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: [path2Parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 200 }, cursor: call1.placeholderCursor,
    }))
    const call2Found = new Set(call2.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    for (const id of call1Found) {
      expect(call2Found.has(id), `call 2 must not re-resolve ${id}; call 1 already did`).toBe(false)
    }
    const union = new Set([...call1Found, ...call2Found])
    expect(union.has(grantedChild) && union.has(grantedChild2), 'both path-1 candidates are resolved, across the two calls').toBe(true)
    expect(call2Found.has(path2Child), 'path 2 finally runs once path 1 finishes, in the resumed call').toBe(true)
  }, 300_000)
})

// The member walk's cursor lives in Valkey. These encode/decode helpers still serve the guest
// whole-space walk's `GuestWalkState` cursor.
describe('placeholder cursor encoding', () => {
  const scope = (over: Partial<PlaceholderCursorScope> = {}): PlaceholderCursorScope => ({
    tenantId: 'zzresume-tenant', subject: 'user:zzresume-subject', spaceId: 'zzresume-space', branchParentId: null, ...over,
  })

  it('round-trips under its own scope', () => {
    const s = scope()
    const token = encodePlaceholderCursor({ hello: 'world' }, s)
    expect(decodePlaceholderCursor<{ hello: string }>(token, s)).toEqual({ hello: 'world' })
  })

  it('rejects a cursor minted for another subject', () => {
    const token = encodePlaceholderCursor({ hello: 'world' }, scope())
    expect(decodePlaceholderCursor(token, scope({ subject: 'user:someone-else' }))).toBeUndefined()
  })

  it('rejects a cursor minted for another branch', () => {
    const token = encodePlaceholderCursor({ hello: 'world' }, scope())
    expect(decodePlaceholderCursor(token, scope({ branchParentId: 'some-other-page' }))).toBeUndefined()
  })

  it('rejects a bit-flipped cursor', () => {
    const s = scope()
    const token = encodePlaceholderCursor({ hello: 'world' }, s)
    const [body, mac] = token.split('.')
    const flipped = `${body!.slice(0, -1)}${body!.at(-1) === 'A' ? 'B' : 'A'}.${mac}`
    expect(decodePlaceholderCursor(flipped, s)).toBeUndefined()
  })

  it('treats garbage, empty and undefined cursors as a restart', () => {
    const s = scope()
    expect(decodePlaceholderCursor(undefined, s)).toBeUndefined()
    expect(decodePlaceholderCursor('', s)).toBeUndefined()
    expect(decodePlaceholderCursor('not-a-real-cursor-at-all', s)).toBeUndefined()
    expect(decodePlaceholderCursor('.', s)).toBeUndefined()
  })

  it('returns expired for an undecodable cursor', async () => {
    const parent = await page(`phresume-restart-p-${STAMP}`, null, { publish: false })
    const child = await page(`phresume-restart-c-${STAMP}`, parent)
    await writeTuples(fgaClient, [{ user: groupGrantee(tenant.id, GROUP), relation: 'view_direct', object: `page:${child}` }])

    // Restarting within the request is `branchPlaceholders`' job (pages.ts).
    const result = await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: [parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 200 }, cursor: 'garbage-not-a-cursor',
    })
    expect(result.status, 'undecodable cursor should be expired').toBe('expired')

    // A fresh call finds the child, so the fixture is valid.
    const fresh = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: [parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 200 },
    }))
    const found = new Set(fresh.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(found.has(child), 'a fresh call finds the child').toBe(true)
  }, 300_000)

  const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

  it('round-trips a frontier with nested ids and repeated ancestors', () => {
    const s = scope()
    const state = {
      frontier: [
        { invisibleId: uuid(1), path: [uuid(0)] },
        { invisibleId: uuid(2), path: [uuid(0)] }, // shares uuid(0) with the entry above
        { invisibleId: uuid(3), path: [] },
      ],
    }
    const token = encodePlaceholderCursor(state, s)
    expect(decodePlaceholderCursor(token, s)).toEqual(state)
  })

  it('stores a repeated ancestor id once', () => {
    const s = scope()
    // 15 entries sharing one ancestor.
    const shared = { frontier: Array.from({ length: 15 }, (_, i) => ({ invisibleId: uuid(i + 1), path: [uuid(0)] })) }
    // 15 entries with distinct ancestors.
    const distinct = { frontier: Array.from({ length: 15 }, (_, i) => ({ invisibleId: uuid(i + 1), path: [uuid(1000 + i)] })) }
    const sharedLen = encodePlaceholderCursor(shared, s).length
    const distinctLen = encodePlaceholderCursor(distinct, s).length
    expect(sharedLen, 'shared ancestors should produce a smaller cursor').toBeLessThan(distinctLen)
  })

  it('throws when the cursor is too large after interning', () => {
    const s = scope()
    // 400 entries with unique 8-ancestor paths: the dictionary alone is ~57,600 bytes.
    const huge = {
      frontier: Array.from({ length: 400 }, (_, i) => ({
        invisibleId: uuid(i),
        path: Array.from({ length: 8 }, (_, j) => uuid(100_000 + i * 8 + j)),
      })),
    }
    expect(() => encodePlaceholderCursor(huge, s)).toThrow(/over the .*-byte budget/)
  })

  it('mints a cursor that fits the size limit', () => {
    const s = scope()
    const small = { frontier: [{ invisibleId: uuid(1), path: [uuid(0)] }] }
    expect(() => encodePlaceholderCursor(small, s)).not.toThrow()
  })
})

describe('restricted scope on a resumed call', () => {
  it('refuses to resolve in a confined scope even with a valid cursor', async () => {
    const parent = await page(`phresume-scope-p-${STAMP}`, null, { publish: false })
    const child = await page(`phresume-scope-c-${STAMP}`, parent)
    await writeTuples(fgaClient, [{ user: groupGrantee(tenant.id, GROUP), relation: 'view_direct', object: `page:${child}` }])

    // Mint a real cursor first, without restriction.
    const call1 = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: [parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 1 }, // just enough to examine the parent node itself
    }))
    expect(call1.placeholderCursor, 'expected a cursor with budget 1').toBeTruthy()

    // Resume inside a scope (a space-narrowed key) that excludes this space. The budget stays at 1 so
    // that an unguarded call would still return a cursor. A missing cursor then means the refusal fired.
    const restricted = expectOk(await runInAuthzScope({ restriction: { spaces: new Set(['some-other-space']) } }, () =>
      resolveTreePlaceholders(valkey, db, fgaClient, {
        spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
        invisibleChildIds: [parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
        budget: { left: 1 }, cursor: call1.placeholderCursor,
      })));
    expect(restricted.placeholders, 'confined scope should get nothing').toEqual([]);
    expect(restricted.placeholderCursor, 'refused call should return no cursor').toBeUndefined();

    // The same call without restriction finds the child.
    const unrestricted = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [],
      invisibleChildIds: [parent], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 200 }, cursor: call1.placeholderCursor,
    }))
    const found = new Set(unrestricted.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    expect(found.has(child), 'sanity: the same resumed call, unrestricted, finds the child').toBe(true)
  }, 300_000)
})

// When the Valkey record behind a cursor is gone (expiry, eviction, restart), `branchPlaceholders`
// restarts the walk within the same request using freshly derived `invisibleChildIds`.
describe('member walk with a lost Valkey record', () => {
  it('restarts within the request and still finds every child', async () => {
    const p0 = await page(`phlost-lost-p0-${STAMP}`, null, { publish: false })
    const c0 = await page(`phlost-lost-c0-${STAMP}`, p0)
    const p1 = await page(`phlost-lost-p1-${STAMP}`, null, { publish: false })
    const c1 = await page(`phlost-lost-c1-${STAMP}`, p1)
    await writeTuples(fgaClient, [
      { user: groupGrantee(tenant.id, GROUP), relation: 'view_direct', object: `page:${c0}` },
      { user: groupGrantee(tenant.id, GROUP), relation: 'view_direct', object: `page:${c1}` },
    ])

    // branchPlaceholders uses the full PLACEHOLDER_NODE_MAX (200) budget and would finish in one call,
    // so mint a resumable cursor with resolveTreePlaceholders under the same scope.
    const minted = expectOk(await resolveTreePlaceholders(valkey, db, fgaClient, {
      spaceId, tenantId: tenant.id, branchParentId: null, subject: READER, groups: [GROUP],
      invisibleChildIds: [p0, p1], toPage: (row: Record<string, unknown>) => ({ id: row.id as string }),
      budget: { left: 2 },
    }))
    expect(minted.placeholderCursor, 'expected a cursor with budget 2').toBeTruthy()

    // Simulate the record being lost between requests.
    await deletePlaceholderStatePointer(valkey, minted.placeholderCursor!)

    const call2 = await branchPlaceholders(valkey, db, fgaClient, {
      spaceId, parentId: null, subject: READER, tenantId: tenant.id, groups: [GROUP],
      cursor: minted.placeholderCursor,
    })
    // Reported as `restarted: true`, as listBranch does for a cursor mismatch.
    expect(call2.restarted, 'expected restarted: true').toBe(true)
    const found = new Set(call2.placeholders.flatMap((n) => n.pages.map((p) => p.id as string)))
    // The restarted walk must find both children.
    expect(found.has(c0), 'the retried call still finds the first child').toBe(true)
    expect(found.has(c1), 'the retried call also finds the second child call1 never reached').toBe(true)
  }, 300_000)
})
