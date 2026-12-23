import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, checkRelation, filterAuthorized, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { buildSearchFilter } from '../search/driver.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { assignRoleInTx } from '../routes/roles.js'
import {
  createSpace, deleteSpace, listAllSpaces, getSpaceWorkspaceAccess, setSpaceWorkspaceAccess,
} from '../routes/spaces.js'
import { createPage, publishPage, setPagePrivate, restrictPageAccess } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const STAMP = Date.now().toString(36)
const asTenant = (id: string, plan = 'business'): Tenant => ({ id, slug: id, plan, isolation: 'logical' }) as Tenant
const OWNER = 'dev-user' //                            tenant admin + space creator (manager)
const W = `wsaccess-member-${STAMP}` //                   a plain member of T with no grant on the space
const W2 = `wsaccess-restricted-${STAMP}` //             a plain member of T, then restricted on one page
const OUTSIDER = `wsaccess-outsider-${STAMP}` //          member of the other tenant only
const NOT_MEMBER = `wsaccess-not-member-${STAMP}` //     a user principal outside tenant#member (named-guest shape)
const AM = `wsaccess-access-manager-${STAMP}` // holds only the space's roster verb
const VIEW_LINK = `wsaccess-view-link-${STAMP}`
const EDIT_LINK = `wsaccess-edit-link-${STAMP}`

let app: FastifyInstance
let pt: PrivateTenant // T
let other: PrivateTenant // U
let db: TenantDb, otherDb: TenantDb
let spaceId: string, otherSpace: string
let pubPage: string, privPage: string, draftPage: string, templateId: string
const extra: { user: string; relation: string; object: string }[] = []

const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
async function publishedPage(title: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: OWNER, title })
  await admin`UPDATE pages SET ydoc = ${ydoc(`${title} body`)} WHERE id = ${p.id}`
  await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  return p.id
}
const view = (user: string, id: string) => check(fgaClient, user, 'view', { type: 'page', id })
const sessionHeaders = async (tenant: PrivateTenant, sub: string) => {
  const sid = await createSession(valkey, { tenantId: tenant.id, sub, role: 'member' })
  return { host: `${tenant.slug}.localhost`, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' }
}
const tplView = (user: string) => fgaClient.check({ user, relation: 'view', object: `template:${templateId}` }).then((r) => r.allowed ?? false)
const index = async (pageId: string) => {
  const doc = await buildSearchDoc(pool, fgaClient, pageId, pt.id)
  if (doc) await driver.upsertDoc(doc)
  return doc
}
// The two search stages as routes/search.ts runs them for a member.
const searchAs = async (sub: string, q: string, tenantId = pt.id): Promise<string[]> => {
  const hits = await driver.search({ tenantId, userId: sub, groups: [], q, tenantMember: true })
  const ok = await filterAuthorized(fgaClient, `user:${sub}`, 'view', hits.map((h) => h.id))
  return hits.filter((h) => ok.has(h.id)).map((h) => h.id)
}

beforeAll(async () => {
  await driver.ensureIndex()
  await storage.ensureBucket()
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'twsaccessa')
  other = await privateTenant(admin, 'twsaccessb')
  db = await acquireTenantDb(asTenant(pt.id))
  otherDb = await acquireTenantDb(asTenant(other.id))
  for (const sub of [W, W2, AM]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${sub}, ${`${sub}@twsaccess.test`}, 'member') ON CONFLICT DO NOTHING`
    extra.push({ user: `user:${sub}`, relation: 'member', object: `tenant:${pt.id}` })
  }
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${other.id}, ${OUTSIDER}, ${`${OUTSIDER}@twsaccess.test`}, 'member') ON CONFLICT DO NOTHING`
  extra.push({ user: `user:${OUTSIDER}`, relation: 'member', object: `tenant:${other.id}` })
  await writeTuples(fgaClient, extra)

  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: OWNER, plan: 'business', name: `wsaccess-${STAMP}` })).id
  otherSpace = (await createSpace(otherDb, fgaClient, { tenantId: other.id, userId: OWNER, plan: 'business', name: `wsaccess-u-${STAMP}` })).id
  pubPage = await publishedPage(`wsaccess pub ${STAMP}`)
  privPage = await publishedPage(`wsaccess priv ${STAMP}`)
  await setPagePrivate(db, fgaClient, driver, { pageId: privPage, tenantId: pt.id, userId: OWNER })
  draftPage = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: OWNER, title: `wsaccess draft ${STAMP}` })).id

  const [tpl] = await admin<{ id: string }[]>`
    INSERT INTO templates (tenant_id, name, body_md, scope, space_id, created_by)
    VALUES (${pt.id}, ${`wsaccess-tpl-${STAMP}`}, '# t', 'space', ${spaceId}, 'user:dev-user') RETURNING id`
  templateId = tpl!.id
  const links = [
    { user: `tenant:${pt.id}`, relation: 'tenant', object: `template:${templateId}` },
    { user: `space:${spaceId}`, relation: 'space', object: `template:${templateId}` },
    { user: `share_link:${VIEW_LINK}`, relation: 'viewer', object: `space:${spaceId}` },
    { user: `share_link:${EDIT_LINK}`, relation: 'editor', object: `space:${spaceId}` },
  ]
  await writeTuples(fgaClient, links); extra.push(...links)

  // The roster verb, granted through a custom role (the only way to get it).
  const roleId = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${roleId}, ${pt.id}, ${`wsaccess-am-${STAMP}`}, ARRAY['manageAccess']::text[], 'resource')`
  await assignRoleInTx(db, fgaClient, driver, {
    tenant: { id: pt.id, plan: 'business' }, roleId, capabilities: ['manageAccess'],
    resourceType: 'space', resourceId: spaceId, principal: `user:${AM}`, actorSub: OWNER,
  })
}, 120_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, extra).catch(() => {})
  for (const id of [pubPage, privPage, draftPage]) await driver.deleteDoc(id).catch(() => {})
  await admin`DELETE FROM templates WHERE id = ${templateId}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: OWNER }).catch(() => {})
  await deleteSpace(otherDb, fgaClient, driver, { tenantId: other.id, spaceId: otherSpace, userId: OWNER }).catch(() => {})
  await db.release(); await otherDb.release()
  await pt.dispose(); await other.dispose()
  await admin.end(); await valkey.quit(); await pool.end()
}, 60_000)

describe('the gate admits only full access holders and workspace admins', () => {
  it('refuses member, other tenant and access manager with the same 403', async () => {
    for (const sub of [W, OUTSIDER, AM]) {
      await expect(setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: sub, level: 'view' }), sub)
        .rejects.toMatchObject({ statusCode: 403 })
    }
    expect(await getSpaceWorkspaceAccess(db, fgaClient, { spaceId, tenantId: pt.id, userId: OWNER })).toMatchObject({ level: null, personal: false })
  })

  it('member count is live members of this tenant, and non-managers get the same 403', async () => {
    const [{ n }] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM members WHERE tenant_id = ${pt.id} AND deactivated_at IS NULL`
    const [{ n: elsewhere }] = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM members WHERE tenant_id = ${other.id} AND deactivated_at IS NULL`
    const got = await getSpaceWorkspaceAccess(db, fgaClient, { spaceId, tenantId: pt.id, userId: OWNER })
    expect(got.memberCount).toBe(n)
    expect(got.memberCount, 'other tenant\'s members should not be counted').not.toBe(n + elsewhere)
    await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${pt.id} AND sub = ${W2}`
    try {
      expect((await getSpaceWorkspaceAccess(db, fgaClient, { spaceId, tenantId: pt.id, userId: OWNER })).memberCount, 'a suspended seat is not counted').toBe(n - 1)
    } finally {
      await admin`UPDATE members SET deactivated_at = NULL WHERE tenant_id = ${pt.id} AND sub = ${W2}`
    }
    await expect(getSpaceWorkspaceAccess(db, fgaClient, { spaceId, tenantId: pt.id, userId: W })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a workspace admin who holds nothing on the space passes through `admin from tenant`', async () => {
    const TADMIN = `wsaccess-admin-${STAMP}`
    const t = { user: `user:${TADMIN}`, relation: 'admin', object: `tenant:${pt.id}` }
    await writeTuples(fgaClient, [t])
    try {
      await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: TADMIN, level: 'view' })
      expect((await getSpaceWorkspaceAccess(db, fgaClient, { spaceId, tenantId: pt.id, userId: OWNER })).level).toBe('view')
      await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: TADMIN, level: null })
      expect((await getSpaceWorkspaceAccess(db, fgaClient, { spaceId, tenantId: pt.id, userId: OWNER })).level).toBeNull()
    } finally {
      await deleteTuples(fgaClient, [t]).catch(() => {})
    }
  })

  it('keeps a personal space\'s setting fixed (409) and always allows turning it off', async () => {
    const personal = await createSpace(db, fgaClient, { tenantId: pt.id, userId: OWNER, plan: 'business', name: `wsaccess-personal-${STAMP}`, personal: true })
    try {
      await expect(setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId: personal.id, tenantId: pt.id, userId: OWNER, level: 'view' }))
        .rejects.toMatchObject({ statusCode: 409, code: 'personal_space_access_fixed' })
      await expect(setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId: personal.id, tenantId: pt.id, userId: OWNER, level: null }))
        .resolves.toEqual({ level: null })
      expect(await check(fgaClient, `user:${W}`, 'view', { type: 'space', id: personal.id })).toBe(false)
    } finally {
      await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId: personal.id, userId: OWNER }).catch(() => {})
    }
  })
})

describe('preset ceiling', () => {
  it.each(['manage', 'moderate', 'manageAccess', 'delete', 'share', 'settings', 'publish', 'admin'])('the write path refuses %s (400)', async (level) => {
    await expect(setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: level as never }))
      .rejects.toMatchObject({ statusCode: 400, code: 'workspace_access_level' })
  })

  it.each(['manager', 'moderator', 'access_manager', 'deleter', 'sharer', 'settings_editor', 'publisher', 'viewer', 'editor'])(
    'the MODEL refuses the workspace userset on space#%s', async (relation) => {
      await expect(writeTuples(fgaClient, [{ user: `tenant:${pt.id}#member`, relation, object: `space:${spaceId}` }]), relation).rejects.toBeTruthy()
    })
})

describe('tenant comes from the space', () => {
  it('refuses a T admin writing to U\'s space (403)', async () => {
    // dev-user administers both tenants, so the FGA manage check passes. RLS and the `space#tenant`
    // read must stop the write.
    await expect(setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId: otherSpace, tenantId: pt.id, userId: OWNER, level: 'edit' }))
      .rejects.toMatchObject({ statusCode: 403 })
    const H = await sessionHeaders(pt, OWNER)
    const res = await app.inject({ method: 'PUT', url: `/spaces/${otherSpace}/workspace-access`, headers: H, payload: { level: 'view', tenantId: other.id } })
    expect(res.statusCode).toBe(403)
    const { tuples } = await fgaClient.read({ object: `space:${otherSpace}` })
    expect((tuples ?? []).filter((t) => t.key?.user?.startsWith('tenant:') && t.key.relation !== 'tenant'), 'no userset landed on U').toEqual([])
  })

  it('ignores a tenant id in the body', async () => {
    const H = await sessionHeaders(pt, OWNER)
    const res = await app.inject({ method: 'PUT', url: `/spaces/${spaceId}/workspace-access`, headers: H, payload: { level: 'view', tenantId: other.id } })
    expect(res.statusCode, res.body).toBe(200)
    const { tuples } = await fgaClient.read({ object: `space:${spaceId}`, relation: 'viewer_member' })
    const usersets = (tuples ?? []).map((t) => t.key?.user).filter((u) => u?.startsWith('tenant:'))
    expect(usersets).toEqual([`tenant:${pt.id}#member`])
    expect((await app.inject({ method: 'GET', url: `/spaces/${spaceId}/workspace-access`, headers: H })).json()).toMatchObject({ level: 'view', personal: false })
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: null })
  })
})

describe('who the setting reaches', () => {
  beforeAll(async () => {
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'view' })
  })

  it('gives members of T the page and space, but not members of U', async () => {
    expect(await view(`user:${W}`, pubPage)).toBe(true)
    expect(await check(fgaClient, `user:${W}`, 'view', { type: 'space', id: spaceId })).toBe(true)
    expect((await listAllSpaces(db, fgaClient, W, pt.id)).map((s) => s.id)).toContain(spaceId)
    expect(await view(`user:${OUTSIDER}`, pubPage)).toBe(false)
    expect(await check(fgaClient, `user:${OUTSIDER}`, 'view', { type: 'space', id: spaceId })).toBe(false)
    expect((await listAllSpaces(otherDb, fgaClient, OUTSIDER, other.id)).map((s) => s.id)).not.toContain(spaceId)
  })

  it('page GET returns 200 to a member and 404 to another tenant\'s member', async () => {
    const mine = await app.inject({ method: 'GET', url: `/pages/${pubPage}`, headers: await sessionHeaders(pt, W) })
    expect(mine.statusCode, mine.body).toBe(200)
    expect(mine.json().capability, 'should be view only').toBe('view')
    const theirs = await app.inject({ method: 'GET', url: `/pages/${pubPage}`, headers: await sessionHeaders(other, OUTSIDER) })
    expect(theirs.statusCode).toBe(404)
    const missing = await app.inject({ method: 'GET', url: `/pages/does-not-exist-${STAMP}`, headers: await sessionHeaders(other, OUTSIDER) })
    expect(theirs.body, 'should match the 404 for a missing page').toBe(missing.body)
  })

  it('gives link guests nothing extra, and templates stay member-only', async () => {
    // The links' existing access is unchanged because the setting adds nothing to it.
    expect(await check(fgaClient, `share_link:${VIEW_LINK}`, 'edit', { type: 'page', id: pubPage })).toBe(false)
    expect(await check(fgaClient, `share_link:${VIEW_LINK}`, 'comment', { type: 'page', id: pubPage })).toBe(false)
    expect(await view(`share_link:${VIEW_LINK}`, privPage)).toBe(false)
    expect(await view(`share_link:${EDIT_LINK}`, privPage)).toBe(false)
    expect(await tplView(`share_link:${VIEW_LINK}`), 'view-link guest: no template').toBe(false)
    expect(await tplView(`share_link:${EDIT_LINK}`), 'edit-link guest: no template').toBe(false)
    expect(await tplView(`user:${W}`), 'the workspace reads the space templates like any member viewer').toBe(true)
    // the model cannot even express a link inside the workspace userset
    await expect(writeTuples(fgaClient, [{ user: `share_link:${VIEW_LINK}`, relation: 'member', object: `tenant:${pt.id}` }])).rejects.toBeTruthy()
  })

  it('does not cover a user outside tenant#member', async () => {
    expect(await view(`user:${NOT_MEMBER}`, pubPage)).toBe(false)
    expect(await check(fgaClient, `user:${NOT_MEMBER}`, 'view', { type: 'space', id: spaceId })).toBe(false)
    expect(await tplView(`user:${NOT_MEMBER}`)).toBe(false)
  })

  it('keeps private pages and drafts out of reach', async () => {
    expect(await view(`user:${W}`, privPage), 'private cuts the space path').toBe(false)
    expect(await view(`user:${W}`, draftPage), 'a draft has no page#space edge').toBe(false)
  })

  it('still applies restricted to one person', async () => {
    expect(await view(`user:${W2}`, pubPage)).toBe(true)
    await restrictPageAccess(db, fgaClient, driver, { pageId: pubPage, tenantId: pt.id, userId: OWNER, principal: `user:${W2}` })
    expect(await view(`user:${W2}`, pubPage), 'the restricted member').toBe(false)
    expect(await view(`user:${W}`, pubPage), 'everyone else keeps it').toBe(true)
  })

  it('applies the comment and edit presets and removes them when turned off', async () => {
    const can = (rel: string) => check(fgaClient, `user:${W}`, rel as never, { type: 'page', id: pubPage })
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'comment' })
    expect([await can('view'), await can('comment'), await can('edit')]).toEqual([true, true, false])
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'edit' })
    expect([await can('view'), await can('comment'), await can('edit')]).toEqual([true, true, true])
    expect(await check(fgaClient, `user:${W}`, 'manage', { type: 'space', id: spaceId }), 'should not exceed edit').toBe(false)
    expect(await check(fgaClient, `user:${W}`, 'delete', { type: 'page', id: pubPage })).toBe(false)
    // one principal, one role: moving down leaves exactly the new preset's tuples
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'view' })
    const { tuples } = await fgaClient.read({ user: `tenant:${pt.id}#member`, object: `space:${spaceId}` })
    expect((tuples ?? []).map((t) => t.key?.relation).sort()).toEqual(['viewer_member'])
    expect([await can('view'), await can('comment'), await can('edit')]).toEqual([true, false, false])
  })
})

describe('search', () => {
  it('buildSearchFilter adds the tenantWide clause only for a caller vouched as a member', () => {
    expect(buildSearchFilter({ tenantId: 'T', userId: 'u', groups: [], tenantMember: true })).toContain('tenantWide = true')
    expect(buildSearchFilter({ tenantId: 'T', userId: 'u', groups: [] }), 'default off').not.toContain('tenantWide')
    expect(buildSearchFilter({ tenantId: 'T', userId: '', groups: [], spaceId: 's', omitViewerFilter: true, tenantMember: true }),
      'the guest scan has no viewer clause at all').not.toContain('tenantWide')
  })

  it('sets tenantWide by published, private and setting', async () => {
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'view' })
    const pub = await buildSearchDoc(pool, fgaClient, pubPage, pt.id)
    const priv = await buildSearchDoc(pool, fgaClient, privPage, pt.id)
    const draft = await buildSearchDoc(pool, fgaClient, draftPage, pt.id)
    expect([pub!.tenantWide, priv!.tenantWide, draft!.tenantWide]).toEqual([true, false, false])
    // and the userset is never mis-filed as a group or a user
    expect(pub!.viewerGroups.some((g) => g.startsWith('tenant:'))).toBe(false)
    expect(pub!.viewerUsers.some((u) => u.startsWith('tenant:'))).toBe(false)
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: null })
    expect((await buildSearchDoc(pool, fgaClient, pubPage, pt.id))!.tenantWide, 'setting off').toBe(false)
  })

  it('finds the page for members only, and stage 2 enforces narrowing before reindex', async () => {
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'view' })
    await index(pubPage); await index(privPage)
    const q = `wsaccess ${STAMP}`
    await expect.poll(() => searchAs(W, q), { timeout: 15_000 }).toContain(pubPage)
    expect(await searchAs(W, q), 'the private page stays out').not.toContain(privPage)
    expect(await searchAs(OUTSIDER, q, other.id), 'another tenant never sees it').toEqual([])
    expect(await searchAs(OUTSIDER, q, pt.id), 'not even naming this tenant: stage 2 refuses').toEqual([])

    // Until the reindex runs, stage 1 may still match the old document, so stage 2 must refuse it.
    const stale = await buildSearchDoc(pool, fgaClient, pubPage, pt.id)
    expect(stale!.tenantWide && stale!.viewerUsers.includes(`user:${W}`) === false, 'stage 1 should match W only through the setting').toBe(true)
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: null })
    expect([...(await filterAuthorized(fgaClient, `user:${W}`, 'view', [pubPage]))], 'stage 2 should refuse the stale candidate').toEqual([])
    // and a rebuild from the store as it now stands drops the setting
    expect((await index(pubPage))!.tenantWide).toBe(false)
  }, 60_000)

  it('removes the stage-1 candidate through the enqueued reindex', async () => {
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: 'comment' })
    await index(pubPage)
    const q = `wsaccess pub ${STAMP}`
    const stage1 = async () => (await driver.search({ tenantId: pt.id, userId: W, groups: [], q, tenantMember: true })).map((h) => h.id)
    await expect.poll(stage1, { timeout: 15_000 }).toContain(pubPage)
    // No manual index(): only the jobs setSpaceWorkspaceAccess enqueued can rebuild the doc.
    await setSpaceWorkspaceAccess(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: OWNER, level: null })
    await expect.poll(stage1, { timeout: 15_000 }).not.toContain(pubPage)
  }, 60_000)
})
