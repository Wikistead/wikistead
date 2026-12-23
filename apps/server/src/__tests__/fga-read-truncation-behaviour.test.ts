// The space-move sweep and the comment-audience toggle read every page of an FGA tuple read, not just
// the first.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, readObjectTuples } from '@wikistead/authz'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, publishPage, movePage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'

let app: FastifyInstance
let db: TenantDb
let spaceA = ''
let spaceB = ''
let movePageId = ''
let audiencePageId = ''
const noise: { user: string; relation: string; object: string }[] = []

const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }

// More than one Read page of tuples.
const siblingsFor = (pageId: string, tag: string) =>
  Array.from({ length: 60 }, (_, i) => ({ user: `user:trunc-${tag}-${i}-${STAMP}`, relation: 'view_direct', object: `page:${pageId}` }))

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceA = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `trunc-a-${STAMP}` })).id
  spaceB = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `trunc-b-${STAMP}` })).id

  movePageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: spaceA, userId: OWNER, title: `trunc-move-${STAMP}` })).id
  audiencePageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: spaceA, userId: OWNER, title: `trunc-aud-${STAMP}` })).id

  // Read returns tuples in insertion order, so the siblings are written first and the deciding
  // tuples (written on publish) land past page one.
  noise.push(...siblingsFor(movePageId, 'mv'), ...siblingsFor(audiencePageId, 'aud'))
  await writeTuples(fgaClient, noise.slice(0, 60))
  await writeTuples(fgaClient, noise.slice(60))

  // Publish after the grants so page#space is the newest tuple.
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: movePageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: audiencePageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, noise).catch(() => {})
  for (const id of [movePageId, audiencePageId]) {
    await deletePage(db, fgaClient, app.searchDriver, { pageId: id, userId: OWNER }).catch(() => {})
  }
  for (const id of [spaceA, spaceB]) {
    await admin`DELETE FROM role_assignments WHERE resource_id = ${id}`.catch(() => {})
    await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: id, userId: OWNER }).catch(() => {})
  }
  await admin`DELETE FROM search_outbox WHERE tenant_id = ${TENANT}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

// The assertion must paginate too (the SDK field is `continuation_token`), so use the shipped helper.
const spaceLinksOf = async (pageId: string): Promise<string[]> =>
  (await readObjectTuples(fgaClient, `page:${pageId}`)).filter((k) => k.relation === 'space').map((k) => k.user)

describe('reads that would be wrong if truncated', () => {
  // Control: a move with no siblings.
  it('a move without siblings keeps the link', async () => {
    const p = (await createPage(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId: spaceA, userId: OWNER, title: `trunc-ctl-${STAMP}` })).id
    await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: p, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
    expect(await spaceLinksOf(p)).toEqual([`space:${spaceA}`])
    await movePage(db, fgaClient, app.searchDriver, { pageId: p, userId: OWNER, parentId: null, afterId: null, spaceId: spaceB })
    const links = await spaceLinksOf(p)
    await deletePage(db, fgaClient, app.searchDriver, { pageId: p, userId: OWNER }).catch(() => {})
    expect(links, 'link moved').toEqual([`space:${spaceB}`])
  }, 180_000)

  it('a space move carries a page whose space link sits past the first read page', async () => {
    expect(await spaceLinksOf(movePageId), 'before: linked to A').toEqual([`space:${spaceA}`])

    await movePage(db, fgaClient, app.searchDriver, { pageId: movePageId, userId: OWNER, parentId: null, afterId: null, spaceId: spaceB })

    const links = await spaceLinksOf(movePageId)
    expect(links, 'page moved to the new space').toEqual([`space:${spaceB}`])
    const [row] = await admin<{ space_id: string }[]>`SELECT space_id FROM pages WHERE id = ${movePageId}`
    expect(row!.space_id, 'database matches FGA').toBe(spaceB)
  }, 180_000)

  it('the page comment-audience toggle reads ON when the wildcards sit past the first read page', async () => {
    // Enable through the API so the wildcards are written after the siblings.
    const on = await app.inject({
      method: 'PATCH', url: `/pages/${audiencePageId}/comment-audience`, headers: dev,
      payload: { guests: true, members: true },
    })
    expect(on.statusCode, 'toggle write succeeds').toBeLessThan(300)

    const read = await app.inject({ method: 'GET', url: `/pages/${audiencePageId}/comment-audience`, headers: dev })
    expect(read.statusCode).toBe(200)
    expect(read.json(), 'toggle reads on').toMatchObject({ guests: true, members: true })
  }, 180_000)
})
