// The search index over-includes a page restricted from the user's group, so the assistant's search tool
// must drop it after the real FGA check.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage, restrictPageAccess } from '../routes/pages.js'
import { LogicalSearchDriver } from '../search/index.js'
import { ASSISTANT_TOOLS } from '../ai/assistant-tools.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const OWNER = 'dev-user'
const MEMBER = 'assistant-restricted-groupmember'
const GROUP = 'group:assistant-restricted-g'

let db: TenantDb
let spaceId: string
let restrictedPageId: string
let visiblePageId: string

const searchTool = ASSISTANT_TOOLS.find((t) => t.name === 'search')!

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  await ensureMembers(TENANT, [MEMBER])
  const groupTuple = { user: `user:${MEMBER}`, relation: 'member', object: GROUP }
  await writeTuples(fgaClient, [groupTuple])

  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `assistant-restricted-${Date.now().toString(36)}` })).id
  // MEMBER can view only through the group.
  await grantSpaceAccess(db, fgaClient, new LogicalSearchDriver(), { tenantId: TENANT, spaceId, userId: OWNER, grantee: `${GROUP}#member`, capability: 'view' })

  restrictedPageId = (await createPage(db, fgaClient, new LogicalSearchDriver(), { tenantId: TENANT, spaceId, userId: OWNER, title: 'Assistant Search Restricted' })).id
  visiblePageId = (await createPage(db, fgaClient, new LogicalSearchDriver(), { tenantId: TENANT, spaceId, userId: OWNER, title: 'Assistant Search Visible' })).id
  await publishPage(db, fgaClient, new LogicalSearchDriver(), { putObject: async () => {} } as never, { pageId: restrictedPageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  await publishPage(db, fgaClient, new LogicalSearchDriver(), { putObject: async () => {} } as never, { pageId: visiblePageId, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })

  // The restriction targets the group. MEMBER is never named directly.
  await restrictPageAccess(db, fgaClient, new LogicalSearchDriver(), { pageId: restrictedPageId, tenantId: TENANT, userId: OWNER, principal: `${GROUP}#member` })
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, memberTuples(TENANT, [MEMBER])).catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: GROUP }]).catch(() => {})
  await deleteObjectTuples(fgaClient, GROUP).catch(() => {})
  for (const id of [restrictedPageId, visiblePageId]) {
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  }
  await deleteSpace(db, fgaClient, new LogicalSearchDriver(), { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await pool.end()
}, 60_000)

describe('in assistant search a group-held restricted page never reaches the model', () => {
  it('FGA denies the restricted page and allows the other one', async () => {
    const canViewRestricted = await check(fgaClient, `user:${MEMBER}`, 'view', { type: 'page', id: restrictedPageId })
    const canViewVisible = await check(fgaClient, `user:${MEMBER}`, 'view', { type: 'page', id: visiblePageId })
    expect(canViewRestricted, 'restricted page is not viewable').toBe(false)
    expect(canViewVisible, 'the group grant gives view').toBe(true)
  })

  it('the search tool drops the restricted page returned by the index', async () => {
    const app = Fastify()
    // The index returns both pages, as it does for group-held restrictions.
    ;(app as unknown as { searchDriver: unknown }).searchDriver = {
      search: async () => [
        { id: restrictedPageId, title: 'Assistant Search Restricted' },
        { id: visiblePageId, title: 'Assistant Search Visible' },
      ],
    }
    ;(app as unknown as { fga: unknown }).fga = fgaClient
    ;(app as unknown as { tenant: unknown }).tenant = { id: TENANT, plan: 'free' }
    app.get('/probe', async (req) => {
      ;(req as unknown as { tenant: unknown }).tenant = { id: TENANT, plan: 'free' }
      ;(req as unknown as { user: unknown }).user = { sub: MEMBER, groups: [] }
      return searchTool.run(req, app, { query: 'Assistant Search' })
    })
    await app.ready()
    try {
      const res = await app.inject({ method: 'GET', url: '/probe' })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { results: { id: string }[] }
      const ids = body.results.map((r) => r.id)
      expect(ids, 'the restricted page is dropped').not.toContain(restrictedPageId)
      expect(ids, 'the visible page is kept').toContain(visiblePageId)
    } finally {
      await app.close()
    }
  })
})
