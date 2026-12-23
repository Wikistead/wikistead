// pageAncestorTitles builds breadcrumbs for the assistant's page cards, truncated at the first ancestor
// the caller cannot view. The route takes ids from the request body, so origins are checked too. Pages
// are published, since drafts are not visible through a space grant.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage, deletePage, restrictPageAccess, pageAncestorTitles } from '../routes/pages.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const OWNER = 'dev-user'
const MEMBER = 'ancestor-titles-member'
const STAMP = Date.now().toString(36)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()

let db: TenantDb
let spaceId: string
let otherSpaceId: string // a space MEMBER has no grant on
// Chain A: root → mid → leaf, mid restricted from MEMBER.
let rootA: string, midA: string, leafA: string
// Chain B: root → mid → leaf, fully visible to MEMBER.
let rootB: string, midB: string, leafB: string
let rootOnly: string // a page with no ancestors at all
// Chain C: root → restrictedOrigin, the origin itself restricted from MEMBER.
let rootC: string, restrictedOrigin: string
let otherSpacePage: string // a page in otherSpaceId

// create and publish as OWNER, so MEMBER's space grant reaches the page
const mk = async (title: string, parentId: string | null, targetSpaceId: string = spaceId): Promise<string> => {
  const p = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId: targetSpaceId, userId: OWNER, title, parentId })
  await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  return p.id
}

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  await ensureMembers(TENANT, [MEMBER])
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `ancestor-titles-${STAMP}` })).id
  await grantSpaceAccess(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, grantee: `user:${MEMBER}`, capability: 'view' })

  rootA = await mk(`1380-root-a-${STAMP}`, null)
  midA = await mk(`1380-mid-a-${STAMP}`, rootA)
  leafA = await mk(`1380-leaf-a-${STAMP}`, midA)
  rootB = await mk(`1380-root-b-${STAMP}`, null)
  midB = await mk(`1380-mid-b-${STAMP}`, rootB)
  leafB = await mk(`1380-leaf-b-${STAMP}`, midB)
  rootOnly = await mk(`1380-root-only-${STAMP}`, null)
  rootC = await mk(`1380-root-c-${STAMP}`, null)
  restrictedOrigin = await mk(`1380-restricted-origin-${STAMP}`, rootC)

  // Restrict one ancestor, so the leaf is visible but that ancestor is not.
  await restrictPageAccess(db, fgaClient, driver, { pageId: midA, tenantId: TENANT, userId: OWNER, principal: `user:${MEMBER}` })
  // Restrict the origin itself. rootC stays visible.
  await restrictPageAccess(db, fgaClient, driver, { pageId: restrictedOrigin, tenantId: TENANT, userId: OWNER, principal: `user:${MEMBER}` })

  // MEMBER has no grant on this space at all.
  otherSpaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `ancestor-titles-other-${STAMP}` })).id
  otherSpacePage = await mk(`1380-other-space-page-${STAMP}`, null, otherSpaceId)
}, 60_000)

afterAll(async () => {
  for (const id of [leafA, midA, rootA, leafB, midB, rootB, rootOnly, restrictedOrigin, rootC]) {
    await deletePage(db, fgaClient, driver, { pageId: id, userId: OWNER }).catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  }
  await deletePage(db, fgaClient, driver, { pageId: otherSpacePage, userId: OWNER }).catch(() => {})
  await deleteObjectTuples(fgaClient, `page:${otherSpacePage}`).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId: otherSpaceId, userId: OWNER }).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(TENANT, [MEMBER])).catch(() => {})
  await db.release()
  await pool.end()
}, 60_000)

describe('pageAncestorTitles truncates at the first ancestor the caller cannot view', () => {
  it('truncates the breadcrumb at a restricted ancestor', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [leafA], subject: `user:${MEMBER}` })
    expect(out[leafA]?.map((a) => a.id)).toEqual([rootA])
  })

  it('a fully visible chain returns every ancestor, root-first', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [leafB], subject: `user:${MEMBER}` })
    expect(out[leafB]?.map((a) => a.id)).toEqual([rootB, midB])
    expect(out[leafB]?.map((a) => a.title)).toEqual([expect.stringContaining('1380-root-b'), expect.stringContaining('1380-mid-b')])
  })

  it('a page with no ancestors answers with an empty array, not an omitted key', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [rootOnly], subject: `user:${MEMBER}` })
    expect(Object.prototype.hasOwnProperty.call(out, rootOnly)).toBe(true)
    expect(out[rootOnly]).toEqual([])
  })

  it('a page id that does not exist in this space is omitted from the result entirely', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: ['not-a-real-page-id'], subject: `user:${MEMBER}` })
    expect(Object.prototype.hasOwnProperty.call(out, 'not-a-real-page-id')).toBe(false)
  })

  it('answers several ids in one call without mixing chains', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [leafA, leafB, rootOnly], subject: `user:${MEMBER}` })
    expect(out[leafA]?.map((a) => a.id)).toEqual([rootA])
    expect(out[leafB]?.map((a) => a.id)).toEqual([rootB, midB])
    expect(out[rootOnly]).toEqual([])
  })

  // Counts queries through a Proxy on the real sql tag.
  it('answering three page ids costs one SQL round trip', async () => {
    let calls = 0
    const realSql = db.sql
    const counting = new Proxy(realSql, { apply(target, thisArg, args) { calls++; return Reflect.apply(target, thisArg, args) } })
    ;(db as unknown as { sql: typeof db.sql }).sql = counting
    try {
      await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [leafA, leafB, rootOnly], subject: `user:${MEMBER}` })
    } finally {
      (db as unknown as { sql: typeof db.sql }).sql = realSql
    }
    expect(calls, 'one recursive CTE for every requested id at once, not one query per id').toBe(1)
  })

  it('the owner sees the full chain for leafA', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [leafA], subject: `user:${OWNER}` })
    expect(out[leafA]?.map((a) => a.id)).toEqual([rootA, midA])
  })
})

describe('pageAncestorTitles never answers for an origin the caller cannot view', () => {
  it('omits a page restricted from the caller', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [restrictedOrigin], subject: `user:${MEMBER}` })
    expect(Object.prototype.hasOwnProperty.call(out, restrictedOrigin), 'a restricted origin must not appear as a key').toBe(false)
  })

  it('the owner gets the same page', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [restrictedOrigin], subject: `user:${OWNER}` })
    expect(out[restrictedOrigin]?.map((a) => a.id)).toEqual([rootC])
  })

  it("omits a page in a space the caller is not a member of", async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId: otherSpaceId, pageIds: [otherSpacePage], subject: `user:${MEMBER}` })
    expect(Object.prototype.hasOwnProperty.call(out, otherSpacePage)).toBe(false)
  })

  it('the owner gets the cross-space page', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId: otherSpaceId, pageIds: [otherSpacePage], subject: `user:${OWNER}` })
    expect(Object.prototype.hasOwnProperty.call(out, otherSpacePage)).toBe(true)
    expect(out[otherSpacePage]).toEqual([]) // a root page: no ancestors, but the key is present
  })

  it('a mixed batch (one visible origin, one restricted origin) answers only for the visible one', async () => {
    const out = await pageAncestorTitles(db, fgaClient, { spaceId, pageIds: [rootOnly, restrictedOrigin], subject: `user:${MEMBER}` })
    expect(Object.prototype.hasOwnProperty.call(out, rootOnly)).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(out, restrictedOrigin)).toBe(false)
  })
})
