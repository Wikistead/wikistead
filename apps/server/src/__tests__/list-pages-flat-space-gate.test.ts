// `listPagesFlat` takes only a `spaceId`, so it must check space access itself. Otherwise the `nextCursor`
// from the unfiltered last row would reveal that the space has pages.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, listPagesFlat } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const CALLER = 'dev-user' // space creator ⇒ manager, so `canOpenSpaceRoot` passes via `viewer`
const STRANGER = `user:lpflat-stranger-${STAMP}` // no tuples anywhere in this space
const EDIT_LINK = `share_link:lpflat-edit-${STAMP}` // space edit link: `editor`, never `viewer`

let tenant: Tenant, db: TenantDb, app: FastifyInstance
let spaceId: string
let otherSpaceId: string
const ids: string[] = []
// Raw rows with no FGA tuples, invisible to everyone. Deleted with SQL because deletePage needs a
// `delete` grant these rows never had.
const rawInvisibleIds: string[] = []

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  spaceId = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: `lpflat-${STAMP}`,
  })).id
  // A second space the stranger also cannot see.
  otherSpaceId = (await createSpace(db, fgaClient, {
    tenantId: tenant.id, userId: CALLER, plan: tenant.plan, name: `lpflat-other-${STAMP}`,
  })).id
  for (let i = 0; i < 3; i++) {
    const id = (await createPage(db, fgaClient, app.searchDriver, {
      tenantId: tenant.id, spaceId, userId: CALLER, title: `lpflat-${i}-${STAMP}`, parentId: null,
    })).id
    ids.push(id)
    // Published, because drafts stay creator-only and the edit-link guest could not see them.
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: id, subject: `user:${CALLER}`, createdBy: `user:${CALLER}` })
  }
  // An edit link grants `space#editor` but never `space#viewer`. `canOpenSpaceRoot` accepts either.
  await writeTuples(fgaClient, [{ user: EDIT_LINK, relation: 'editor', object: `space:${spaceId}` }])
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [{ user: EDIT_LINK, relation: 'editor', object: `space:${spaceId}` }]).catch(() => {})
  if (rawInvisibleIds.length) await admin`DELETE FROM pages WHERE id = ANY(${rawInvisibleIds})`.catch(() => {})
  for (const id of [...ids].reverse()) {
    await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: CALLER }).catch(() => {})
  }
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId, userId: CALLER }).catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: tenant.id, spaceId: otherSpaceId, userId: CALLER }).catch(() => {})
  await db.release(); await app.close(); await pool.end({ timeout: 5 }); await admin.end()
}, 300_000)

describe('listPagesFlat space access check', () => {
  it('returns 404 to a caller who cannot view the space', async () => {
    await expect(listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER }))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('returns the same 404 on a repeated call', async () => {
    const first = await listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER }).catch((e) => e)
    const second = await listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER }).catch((e) => e)
    expect(first).toMatchObject({ statusCode: 404 })
    expect(second).toMatchObject({ statusCode: 404, message: first.message })
  })

  it('returns the same 404 whatever cursor is passed', async () => {
    const noCursor = await listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER }).catch((e) => e)
    const realCursor = await listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER, cursor: ids[0]! }).catch((e) => e)
    const inventedCursor = await listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER, cursor: 'not-a-real-id' }).catch((e) => e)
    for (const res of [noCursor, realCursor, inventedCursor]) {
      expect(res).toMatchObject({ statusCode: 404, message: noCursor.message })
    }
  })

  it('returns 404 for another space the stranger cannot see', async () => {
    await expect(listPagesFlat(db, fgaClient, { spaceId: otherSpaceId, subject: STRANGER }))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('answers a missing space and an inaccessible space identically', async () => {
    // A missing space and an inaccessible one must be indistinguishable, so the response does not
    // reveal whether the space exists.
    const absent = await listPagesFlat(db, fgaClient, { spaceId: `lpflat-no-such-space-${STAMP}`, subject: STRANGER }).catch((e) => e)
    // Assert the 404 first so the comparisons below cannot pass on three resolved values.
    expect(absent).toMatchObject({ statusCode: 404 })
    const invisibleButReal = await listPagesFlat(db, fgaClient, { spaceId, subject: STRANGER }).catch((e) => e)
    const anotherSpace = await listPagesFlat(db, fgaClient, { spaceId: otherSpaceId, subject: STRANGER }).catch((e) => e)
    for (const res of [invisibleButReal, anotherSpace]) {
      expect(res).toMatchObject({ statusCode: absent.statusCode, message: absent.message })
    }
  })

  it('pages through the space for a member', async () => {
    const res = await listPagesFlat(db, fgaClient, { spaceId, subject: `user:${CALLER}`, limit: 2 })
    expect(res.pages.length).toBe(2)
    expect(res.nextCursor).toBeTruthy()
    const rest = await listPagesFlat(db, fgaClient, { spaceId, subject: `user:${CALLER}`, cursor: res.nextCursor! })
    expect(rest.pages.length).toBe(1)
    expect(rest.nextCursor).toBeNull()
  })

  it('returns a cursor for a window whose rows are all invisible', async () => {
    // A member can land on a window where every row is invisible. The cursor must come from the last
    // unfiltered row, or an empty window would look like the end of the list.
    const at = new Date()
    for (let i = 0; i < 3; i++) {
      const id = `lpflat-raw-inv-${i}-${STAMP}`
      // Sorts after every page in `ids`.
      await admin`INSERT INTO pages (id, tenant_id, space_id, title, position, created_at)
        VALUES (${id}, ${tenant.id}, ${spaceId}, ${id}, ${1_000_000 + i}, ${new Date(at.getTime() + i)})`
      rawInvisibleIds.push(id)
    }
    // Reach the window with a real cursor, since a raw page id is not a valid cursor.
    const first = await listPagesFlat(db, fgaClient, { spaceId, subject: `user:${CALLER}`, limit: 3 })
    expect(first.pages.map((p) => p.id)).toEqual(ids)
    expect(first.nextCursor, 'more rows exist after ids[2]').toBeTruthy()
    const res = await listPagesFlat(db, fgaClient, { spaceId, subject: `user:${CALLER}`, cursor: first.nextCursor!, limit: 2 })
    expect(res.pages, 'no visible rows in this window').toEqual([])
    expect(res.nextCursor, 'cursor still returned').not.toBeNull()
    // The cursor must not contain the ids of invisible rows.
    for (const rawId of rawInvisibleIds) expect(res.nextCursor).not.toContain(rawId)
  })

  it('keeps a restricted row\'s id out of the cursor', async () => {
    // Insert an invisible row between ids[0] and ids[1], so a window of 2 ends on the restricted row.
    const [p0] = await admin<{ position: number }[]>`SELECT position FROM pages WHERE id = ${ids[0]!}`
    const [p1] = await admin<{ position: number }[]>`SELECT position FROM pages WHERE id = ${ids[1]!}`
    const restrictedId = `lpflat-mid-inv-${STAMP}`
    await admin`INSERT INTO pages (id, tenant_id, space_id, title, position, created_at)
      VALUES (${restrictedId}, ${tenant.id}, ${spaceId}, ${restrictedId}, ${(p0.position + p1.position) / 2}, now())`
    rawInvisibleIds.push(restrictedId)
    const res = await listPagesFlat(db, fgaClient, { spaceId, subject: `user:${CALLER}`, limit: 2 })
    expect(res.pages.map((p) => p.id), 'restricted row excluded').toEqual([ids[0]])
    expect(res.nextCursor, 'cursor returned').toBeTruthy()
    expect(res.nextCursor, "restricted row id leaked into the cursor").not.toContain(restrictedId)
  })

  it('lets a space edit-link guest list published pages', async () => {
    // The guest holds only `editor` on the space, and `page#edit_from_space` implies view of published pages.
    const res = await listPagesFlat(db, fgaClient, { spaceId, subject: EDIT_LINK })
    expect(res.pages.map((p) => p.id).sort()).toEqual([...ids].sort())
    expect(res.nextCursor).toBeNull()
  })
})
