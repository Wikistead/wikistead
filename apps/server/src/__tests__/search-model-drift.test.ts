// doc-builder mirrors model.fga's `view` graph by hand. Over-including `restricted` principals is fine
// (stage 2 filters them), but under-including would hide results.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { assignRoleInTx } from '../routes/roles.js'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage, grantPageAccess, restrictPageAccess, setPagePrivate, movePage } from '../routes/pages.js'
import type { Tenant, SearchDoc } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const OWNER = 'dev-user'

// The principal matrix. GM is granted via a GROUP; everyone else directly. OUT has nothing.
const V = 'drift-viewer', E = 'drift-editor', M = 'drift-manager', GM = 'drift-group-member'
const PD = 'drift-page-direct', AL = 'drift-allowlisted', RS = 'drift-restricted', OUT = 'drift-outsider'
// The membership verb reaches page view through `viewer`, so its holder must appear in the
// denormalized doc. This principal catches doc-builder forgetting access_manager.
const AM = 'drift-access-manager'
const GROUP = 'group:drift-g'
const MEMBERS: { sub: string; groups: string[] }[] = [
  { sub: V, groups: [] }, { sub: E, groups: [] }, { sub: M, groups: [] }, { sub: GM, groups: ['drift-g'] },
  { sub: PD, groups: [] }, { sub: AL, groups: [] }, { sub: RS, groups: [] }, { sub: OUT, groups: [] },
  { sub: AM, groups: [] },
]

let db: TenantDb
let spaceId: string
let pubPage: string, privPage: string, draftPage: string, folderPage: string, childPage: string, publicPage: string
const cleanupTuples: { user: string; relation: string; object: string }[] = []
const pages: string[] = []

const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
async function publishedPage(title: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, title })
  pages.push(p.id)
  await admin`UPDATE pages SET ydoc = ${ydoc(`${title} body`)} WHERE id = ${p.id}`
  await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  return p.id
}

// stage-1 visibility as routes/search.ts filters: public, the member, or one of their groups.
function stage1Visible(doc: SearchDoc, sub: string, groups: string[]): boolean {
  if (doc.isPublic) return true
  if (doc.viewerUsers.includes(`user:${sub}`)) return true
  return groups.some((g) => doc.viewerGroups.includes(`group:${g}`))
}

beforeAll(async () => {
  await driver.ensureIndex()
  await storage.ensureBucket()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'free', name: `drift-${Date.now().toString(36)}` })).id

  // Grants through the real routes, one per principal class.
  await grantSpaceAccess(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, grantee: `user:${V}`, capability: 'view' })
  await grantSpaceAccess(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, grantee: `user:${E}`, capability: 'edit' })
  await grantSpaceAccess(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, grantee: `user:${M}`, capability: 'manage' })
  await grantSpaceAccess(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, grantee: `${GROUP}#member`, capability: 'view' })
  const groupTuple = { user: `user:${GM}`, relation: 'member', object: GROUP }
  await writeTuples(fgaClient, [groupTuple]); cleanupTuples.push(groupTuple)
  // the roster verb comes through a custom role, and the tuples are the same either way
  {
    const roleId = randomUUID()
    await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope)
                 VALUES (${roleId}, ${TENANT}, ${`drift-am-${Date.now().toString(36)}`}, ARRAY['manageAccess']::text[], 'resource')`
    await assignRoleInTx(db, fgaClient, driver, {
      tenant: { id: TENANT, plan: 'free' }, roleId, capabilities: ['manageAccess'],
      resourceType: 'space', resourceId: spaceId, principal: `user:${AM}`, actorSub: OWNER,
    })
  }
  // RS is a space viewer whose view is removed per page (the allowed over-inclusion).
  await grantSpaceAccess(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, grantee: `user:${RS}`, capability: 'view' })

  pubPage = await publishedPage('drift pub')
  privPage = await publishedPage('drift priv')
  folderPage = await publishedPage('drift folder')
  childPage = await publishedPage('drift child')
  publicPage = await publishedPage('drift public')
  draftPage = (await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER, title: 'drift draft' })).id
  pages.push(draftPage)

  await grantPageAccess(db, fgaClient, driver, { pageId: pubPage, tenantId: TENANT, userId: OWNER, grantee: `user:${PD}`, relation: 'view' })
  await grantPageAccess(db, fgaClient, driver, { pageId: draftPage, tenantId: TENANT, userId: OWNER, grantee: `user:${PD}`, relation: 'view' })
  await restrictPageAccess(db, fgaClient, driver, { pageId: pubPage, tenantId: TENANT, userId: OWNER, principal: `user:${RS}` })
  await setPagePrivate(db, fgaClient, driver, { pageId: privPage, tenantId: TENANT, userId: OWNER })
  await grantPageAccess(db, fgaClient, driver, { pageId: privPage, tenantId: TENANT, userId: OWNER, grantee: `user:${AL}`, relation: 'view' })
  await movePage(db, fgaClient, driver, { pageId: childPage, userId: OWNER, parentId: folderPage, afterId: null })
  await grantPageAccess(db, fgaClient, driver, { pageId: folderPage, tenantId: TENANT, userId: OWNER, grantee: `user:${PD}`, relation: 'view' })
  // public: the view_base@user:* tuple setPagePublic writes, written directly to skip the tenant switch.
  const pub = { user: 'user:*', relation: 'view_base', object: `page:${publicPage}` }
  await writeTuples(fgaClient, [pub]); cleanupTuples.push(pub)
}, 120_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanupTuples).catch(() => {})
  for (const id of pages) {
    await admin`DELETE FROM revisions WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await admin.end()
  await pool.end()
}, 60_000)

describe('search denormalization matches the FGA view model', () => {
  // The allowed over-inclusions; the final per-result check removes them. No other difference is expected.
  const ALLOWED_OVER: Record<string, string[]> = {
    // restricted removes view in the model. doc-builder ignores it on purpose.
    get pubPage() { return [RS] },
  }

  it('matches FGA view for every principal and page', async () => {
    const cases: [string, string][] = [
      ['pubPage', pubPage], ['privPage', privPage], ['draftPage', draftPage],
      ['folderPage', folderPage], ['childPage', childPage], ['publicPage', publicPage],
    ]
    const failures: string[] = []
    for (const [name, pageId] of cases) {
      const doc = await buildSearchDoc(pool, fgaClient, pageId, TENANT)
      expect(doc, `${name} indexed`).not.toBeNull()
      for (const m of MEMBERS) {
        const fgaView = await check(fgaClient, `user:${m.sub}`, 'view', { type: 'page', id: pageId })
        const s1 = stage1Visible(doc!, m.sub, m.groups)
        if (fgaView && !s1) failures.push(`UNDER-inclusion (authorized result hidden): ${m.sub} on ${name}`)
        if (!fgaView && s1 && !(ALLOWED_OVER[name] ?? []).includes(m.sub)) {
          failures.push(`over-inclusion beyond the documented set (stage-2 will catch, but the mirror drifted): ${m.sub} on ${name}`)
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([])
  }, 120_000)

  it('sets isPublic only for the public page', async () => {
    const doc = await buildSearchDoc(pool, fgaClient, publicPage, TENANT)
    expect(doc!.isPublic).toBe(true)
    const priv = await buildSearchDoc(pool, fgaClient, privPage, TENANT)
    expect(priv!.isPublic, 'private page should not be public').toBe(false)
  })
})
