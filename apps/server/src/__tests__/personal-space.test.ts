import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, filterAuthorized, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { requireAssignmentAuthority } from '../routes/roles.js'
import { ensurePersonalSpace, createSpace, deleteSpace, listAllSpaces, listAdminSpaces, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, publishPage } from '../routes/pages.js'
import { reconcilePersonalSpaceMarkers, formatMarkerReconcile, startPersonalSpaceMarkerReconcile } from '../personal-space-marker.js'
import { saveTemplate, listTemplates } from '../routes/templates.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

const CREATOR = `perspace-creator-${STAMP}` //  the workspace's creator (an admin): owns the personal space
const ADMIN = 'dev-user' //                  another admin of the same workspace (privateTenant seats it)
const MEMBER = `perspace-member-${STAMP}` //    an ordinary member
const ADMIN2 = `perspace-admin2-${STAMP}` //    a second admin racing for the first sign-in
const OUTSIDER = `perspace-outsider-${STAMP}` // an admin of another workspace

let app: FastifyInstance
let pt: PrivateTenant, other: PrivateTenant, race: PrivateTenant
let db: TenantDb, otherDb: TenantDb, raceDb: TenantDb
let personalSpaceId = '', ordinarySpaceId = '', pageId = ''
const extra: { user: string; relation: string; object: string }[] = []

const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
const personalSpacesIn = (tenantId: string) =>
  admin<{ id: string; personal_owner_sub: string }[]>`SELECT id, personal_owner_sub FROM spaces WHERE tenant_id = ${tenantId} AND personal_owner_sub IS NOT NULL`
const pending = async (tenantId: string) =>
  (await admin<{ p: boolean }[]>`SELECT personal_space_pending AS p FROM tenants WHERE id = ${tenantId}`)[0]!.p
const signIn = (d: TenantDb, tenantId: string, userId: string, role: string) =>
  ensurePersonalSpace(d, fgaClient, { tenantId, userId, name: `${userId}'s Space`, plan: 'business', role })
const headersFor = async (tenant: PrivateTenant, sub: string) => {
  const sid = await createSession(valkey, { tenantId: tenant.id, sub, role: sub === MEMBER ? 'member' : 'admin' })
  return { host: `${tenant.slug}.localhost`, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' }
}
const searchAs = async (sub: string, q: string): Promise<string[]> => {
  const hits = await driver.search({ tenantId: pt.id, userId: sub, groups: [], q, tenantMember: true })
  const ok = await filterAuthorized(fgaClient, `user:${sub}`, 'view', hits.map((h) => h.id))
  return hits.filter((h) => ok.has(h.id)).map((h) => h.id)
}
const seat = async (tenantId: string, sub: string, role: 'admin' | 'member') => {
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${sub}, ${`${sub}@perspace.test`}, ${role}) ON CONFLICT DO NOTHING`
  const t = [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }]
  if (role === 'admin') t.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` })
  await writeTuples(fgaClient, t); extra.push(...t)
}

beforeAll(async () => {
  await driver.ensureIndex()
  await storage.ensureBucket()
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'tperspacea')
  other = await privateTenant(admin, 'tperspaceb')
  race = await privateTenant(admin, 'tperspacec')
  db = await acquireTenantDb(asTenant(pt.id))
  otherDb = await acquireTenantDb(asTenant(other.id))
  raceDb = await acquireTenantDb(asTenant(race.id))
  await seat(pt.id, CREATOR, 'admin')
  await seat(pt.id, MEMBER, 'member')
  await seat(race.id, ADMIN2, 'admin')
  await seat(other.id, OUTSIDER, 'admin')
  // A reused private tenant may carry an earlier run's personal space, so start from "brand-new workspace".
  for (const t of [pt, other, race]) {
    for (const s of await personalSpacesIn(t.id)) await deleteSpace(await acquireTenantDb(asTenant(t.id)), fgaClient, driver, { tenantId: t.id, spaceId: s.id, userId: s.personal_owner_sub }).catch(() => {})
    await admin`DELETE FROM spaces WHERE tenant_id = ${t.id} AND personal_owner_sub IS NOT NULL`
    await admin`UPDATE tenants SET personal_space_pending = true WHERE id = ${t.id}`
  }
}, 120_000)

afterAll(async () => {
  await app.close()
  if (pageId) await driver.deleteDoc(pageId).catch(() => {})
  for (const [d, t] of [[db, pt], [otherDb, other], [raceDb, race]] as const) {
    for (const s of await admin<{ id: string }[]>`SELECT id FROM spaces WHERE tenant_id = ${t.id}`) {
      await deleteSpace(d, fgaClient, driver, { tenantId: t.id, spaceId: s.id, userId: CREATOR }).catch(() => {})
      const { tuples } = await fgaClient.read({ object: `space:${s.id}` })
      await fgaClient.write({ deletes: (tuples ?? []).map((x) => x.key!).filter(Boolean) }).catch(() => {})
    }
  }
  await admin`DELETE FROM templates WHERE tenant_id = ${pt.id}`.catch(() => {})
  await deleteTuples(fgaClient, extra).catch(() => {})
  await db.release(); await otherDb.release(); await raceDb.release()
  await pt.dispose(); await other.dispose(); await race.dispose()
  await valkey.quit(); await pool.end(); await admin.end()
}, 120_000)

describe('when a personal space is made', () => {
  it('makes none on joining, so an ordinary member signing in first is still owed one', async () => {
    await signIn(db, pt.id, MEMBER, 'member')
    expect(await personalSpacesIn(pt.id)).toHaveLength(0)
    expect(await pending(pt.id)).toBe(true)
  })

  it("the creator's first sign-in makes one owner-only space and clears the flag", async () => {
    await signIn(db, pt.id, CREATOR, 'admin')
    const rows = await personalSpacesIn(pt.id)
    expect(rows.map((r) => r.personal_owner_sub)).toEqual([CREATOR])
    personalSpaceId = rows[0]!.id
    expect(await pending(pt.id)).toBe(false)
  })

  it('neither a later admin nor a repeat sign-in makes another one', async () => {
    await signIn(db, pt.id, ADMIN, 'admin')
    await signIn(db, pt.id, CREATOR, 'admin')
    expect((await personalSpacesIn(pt.id)).map((r) => r.personal_owner_sub)).toEqual([CREATOR])
  })

  it('a deleted personal space never comes back on the next sign-in', async () => {
    await signIn(otherDb, other.id, OUTSIDER, 'admin')
    const [made] = await personalSpacesIn(other.id)
    expect(made).toBeDefined()
    await deleteSpace(otherDb, fgaClient, driver, { tenantId: other.id, spaceId: made!.id, userId: OUTSIDER })
    expect(await personalSpacesIn(other.id)).toHaveLength(0)
    await signIn(otherDb, other.id, OUTSIDER, 'admin')
    await signIn(otherDb, other.id, OUTSIDER, 'admin')
    expect(await personalSpacesIn(other.id)).toHaveLength(0)
  })

  it('two simultaneous first sign-ins make exactly one', async () => {
    const raceDb2 = await acquireTenantDb(asTenant(race.id))
    try {
      await Promise.all([signIn(raceDb, race.id, ADMIN, 'admin'), signIn(raceDb2, race.id, ADMIN2, 'admin')])
    } finally { await raceDb2.release() }
    expect(await personalSpacesIn(race.id)).toHaveLength(1)
    expect(await pending(race.id)).toBe(false)
  })
})

describe('shows a personal space to its owner only', () => {
  beforeAll(async () => {
    const p = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId: personalSpaceId, userId: CREATOR, title: `perspace secret ${STAMP}` })
    pageId = p.id
    await admin`UPDATE pages SET ydoc = ${ydoc(`perspace secret body ${STAMP}`)} WHERE id = ${p.id}`
    await publishPage(db, fgaClient, driver, storage, { pageId: p.id, subject: `user:${CREATOR}`, createdBy: `user:${CREATOR}` })
    const doc = await buildSearchDoc(pool, fgaClient, p.id, pt.id)
    if (doc) await driver.upsertDoc(doc)
    ordinarySpaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: CREATOR, plan: 'business', name: `perspace-shared-${STAMP}` })).id
  }, 60_000)

  it('only the owner can manage and view in FGA', async () => {
    expect(await check(fgaClient, `user:${CREATOR}`, 'manage', { type: 'space', id: personalSpaceId })).toBe(true)
    expect(await check(fgaClient, `user:${CREATOR}`, 'view', { type: 'page', id: pageId })).toBe(true)
    for (const who of [ADMIN, MEMBER, OUTSIDER]) {
      expect(await check(fgaClient, `user:${who}`, 'view', { type: 'space', id: personalSpaceId })).toBe(false)
      expect(await check(fgaClient, `user:${who}`, 'manage', { type: 'space', id: personalSpaceId })).toBe(false)
      expect(await check(fgaClient, `user:${who}`, 'view', { type: 'page', id: pageId })).toBe(false)
    }
    // The cut is the personal space's alone: the admin still reaches an ordinary space.
    expect(await check(fgaClient, `user:${ADMIN}`, 'manage', { type: 'space', id: ordinarySpaceId })).toBe(true)
  })

  it('listSpaces and the admin console list leave it out for the admin', async () => {
    expect((await listAllSpaces(db, fgaClient, CREATOR, pt.id)).map((s) => s.id)).toContain(personalSpaceId)
    expect((await listAllSpaces(db, fgaClient, ADMIN, pt.id)).map((s) => s.id)).not.toContain(personalSpaceId)
    expect((await listAllSpaces(db, fgaClient, MEMBER, pt.id)).map((s) => s.id)).not.toContain(personalSpaceId)
    const consoleList = (await listAdminSpaces(db, fgaClient, { tenantId: pt.id, userId: ADMIN })).map((s) => s.id)
    expect(consoleList).not.toContain(personalSpaceId)
    expect(consoleList).toContain(ordinarySpaceId)
  })

  it('gives the owner the page and answers the admin 404 on page, space and export routes', async () => {
    const asAdmin = await headersFor(pt, ADMIN)
    const paths = [
      `/pages/${pageId}`, `/pages/${pageId}/export`, `/pages/${pageId}/export.html`, `/pages/${pageId}/revisions`,
      `/pages/${pageId}/comments`, `/spaces/${personalSpaceId}/export`,
      `/spaces/${personalSpaceId}/info`,
    ]
    for (const url of paths) {
      const res = await app.inject({ method: 'GET', url, headers: asAdmin })
      expect({ url, status: res.statusCode }).toEqual({ url, status: 404 })
    }
    // The roster route answers 403 here and for a nonexistent space alike.
    const roster = await app.inject({ method: 'GET', url: `/spaces/${personalSpaceId}/access`, headers: asAdmin })
    const nowhere = await app.inject({ method: 'GET', url: `/spaces/00000000-0000-4000-8000-000000000000/access`, headers: asAdmin })
    expect(roster.statusCode).toBe(nowhere.statusCode)
    expect(roster.statusCode).toBeGreaterThanOrEqual(403)
    const listed = await app.inject({ method: 'GET', url: '/spaces', headers: asAdmin })
    expect(listed.body).not.toContain(personalSpaceId)
    // The tree route answers any member with the pages they may view. It must not include this one.
    const tree = await app.inject({ method: 'GET', url: `/spaces/${personalSpaceId}/pages`, headers: asAdmin })
    expect(tree.body).not.toContain(pageId)
    expect(tree.body).not.toContain(`perspace secret ${STAMP}`)
    const owner = await app.inject({ method: 'GET', url: `/pages/${pageId}`, headers: await headersFor(pt, CREATOR) })
    expect(owner.statusCode).toBe(200)
  })

  it('omits admins from denormalised search viewers, and neither stage returns the page', async () => {
    const doc = await buildSearchDoc(pool, fgaClient, pageId, pt.id)
    expect(doc?.viewerUsers).toContain(`user:${CREATOR}`)
    expect(doc?.viewerUsers).not.toContain(`user:${ADMIN}`)
    expect(await searchAs(ADMIN, `secret ${STAMP}`)).not.toContain(pageId)
    const res = await app.inject({ method: 'GET', url: `/search?q=${encodeURIComponent(`perspace secret ${STAMP}`)}`, headers: await headersFor(pt, ADMIN) })
    expect(res.body).not.toContain(pageId)
    expect(await searchAs(CREATOR, `secret ${STAMP}`)).toContain(pageId)
  })

  it('admins cannot assign themselves a role on a personal space or its page', async () => {
    // A 404 here (never 403) so the refusal does not confirm a personal space the caller cannot see.
    for (const [resourceType, resourceId] of [['space', personalSpaceId], ['page', pageId]] as const) {
      await expect(requireAssignmentAuthority(fgaClient, { sub: ADMIN, tenantId: pt.id, resourceType, resourceId, capabilities: ['view'] }))
        .rejects.toMatchObject({ statusCode: 404 })
    }
    // The bypass still covers an ordinary space.
    await expect(requireAssignmentAuthority(fgaClient, { sub: ADMIN, tenantId: pt.id, resourceType: 'space', resourceId: ordinarySpaceId, capabilities: ['view'] }))
      .resolves.toBeUndefined()
  })

})

describe('templates made from personal content stay private to the owner', () => {
  let personalTpl = '', spaceTpl = '', sharedTpl = ''
  const tpl = (who: string, relation: 'view' | 'manage', id: string) =>
    fgaClient.check({ user: `user:${who}`, relation, object: `template:${id}` }).then((r) => r.allowed ?? false)
  beforeAll(async () => {
    personalTpl = (await saveTemplate(db, fgaClient, { tenantId: pt.id, userId: CREATOR, fromPageId: pageId, name: `perspace-p-${STAMP}`, scope: 'personal' })).id
    spaceTpl = (await saveTemplate(db, fgaClient, { tenantId: pt.id, userId: CREATOR, fromPageId: pageId, name: `perspace-s-${STAMP}`, scope: 'space', spaceId: personalSpaceId })).id
    sharedTpl = (await saveTemplate(db, fgaClient, { tenantId: pt.id, userId: CREATOR, fromPageId: pageId, name: `perspace-t-${STAMP}`, scope: 'tenant' })).id
  }, 60_000)

  it('only the owner views or manages personal-scope templates, not the admin', async () => {
    for (const id of [personalTpl, spaceTpl]) {
      expect(await tpl(CREATOR, 'manage', id)).toBe(true)
      expect(await tpl(CREATOR, 'view', id)).toBe(true)
      expect(await tpl(ADMIN, 'manage', id)).toBe(false)
      expect(await tpl(ADMIN, 'view', id)).toBe(false)
    }
    const listed = (await listTemplates(db, fgaClient, { userId: ADMIN })).map((t) => t.id)
    expect(listed).not.toContain(personalTpl)
    expect(listed).not.toContain(spaceTpl)
    // A workspace-scope template stays manageable by the admin.
    expect(await tpl(ADMIN, 'manage', sharedTpl)).toBe(true)
  })

  it('the boot reconciler marks a personal-scope template saved before the marker existed', async () => {
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'personal', object: `template:${personalTpl}` }])
    expect(await tpl(ADMIN, 'manage', personalTpl)).toBe(true)
    const r = await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(r.templatesMarked).toBeGreaterThanOrEqual(1)
    expect(await tpl(ADMIN, 'manage', personalTpl)).toBe(false)
  }, 60_000)
})

describe('the role routes answer a personal-space target exactly as they answer an unknown id', () => {
  const NOWHERE_PAGE = '00000000-0000-4000-8000-0000000000aa'
  const NOWHERE_SPACE = '00000000-0000-4000-8000-0000000000bb'
  let roleId = ''
  beforeAll(async () => {
    const r = await app.inject({ method: 'POST', url: '/admin/roles', headers: await headersFor(pt, CREATOR), payload: { name: `perspace-role-${STAMP}`, capabilities: ['view'] } })
    expect(r.statusCode, r.body).toBe(201)
    roleId = (r.json() as { id: string }).id
  }, 60_000)
  afterAll(async () => {
    if (!roleId) return
    const { 'content-type': _ct, ...h } = await headersFor(pt, CREATOR)
    await app.inject({ method: 'DELETE', url: `/admin/roles/${roleId}?holders=remove`, headers: h }).catch(() => {})
  })
  const same = (a: { statusCode: number; body: string }, b: { statusCode: number; body: string }) =>
    expect({ status: a.statusCode, body: a.body }).toEqual({ status: b.statusCode, body: b.body })

  it('gives admin and member the same 404 on assigning on space, page or draft', async () => {
    const draft = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId: personalSpaceId, userId: CREATOR, title: `perspace adraft ${STAMP}` })
    for (const who of [ADMIN, MEMBER]) {
      const h = await headersFor(pt, who)
      const post = (resourceType: string, resourceId: string) =>
        app.inject({ method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: h, payload: { resourceType, resourceId, principal: `user:${who}` } })
      const nowherePage = await post('page', NOWHERE_PAGE)
      expect(nowherePage.statusCode).toBe(404)
      same(await post('page', pageId), nowherePage)
      same(await post('page', draft.id), nowherePage)
      same(await post('space', personalSpaceId), await post('space', NOWHERE_SPACE))
    }
  }, 60_000)

  it('answers admin and member on list as for an unknown id', async () => {
    // The owner's own assignment, which a listing that ignored the hidden flag would return.
    const own = await app.inject({ method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: await headersFor(pt, CREATOR), payload: { resourceType: 'space', resourceId: personalSpaceId, principal: `user:${MEMBER}` } })
    expect(own.statusCode, own.body).toBeLessThan(300)
    for (const who of [ADMIN, MEMBER]) {
      const h = await headersFor(pt, who)
      const list = (resourceType: string, resourceId: string) =>
        app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=${resourceType}&resourceId=${resourceId}`, headers: h })
      same(await list('page', pageId), await list('page', NOWHERE_PAGE))
      same(await list('space', personalSpaceId), await list('space', NOWHERE_SPACE))
      same(
        await app.inject({ method: 'GET', url: `/pages/${pageId}/assignable-roles`, headers: h }),
        await app.inject({ method: 'GET', url: `/pages/${NOWHERE_PAGE}/assignable-roles`, headers: h }),
      )
      same(
        await app.inject({ method: 'GET', url: `/spaces/${personalSpaceId}/assignable-roles`, headers: h }),
        await app.inject({ method: 'GET', url: `/spaces/${NOWHERE_SPACE}/assignable-roles`, headers: h }),
      )
    }
    // The owner can still list their own space.
    const mine = await app.inject({ method: 'GET', url: `/admin/roles/assignments?resourceType=space&resourceId=${personalSpaceId}`, headers: await headersFor(pt, CREATOR) })
    expect(mine.statusCode).toBe(200)
    expect(mine.body).toContain(`user:${MEMBER}`)
  }, 60_000)
})

describe('a draft in a personal space is out of the admin\'s assign-anywhere bypass too', () => {
  it('refuses the admin on a personal-space draft but not an ordinary one', async () => {
    const draft = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId: personalSpaceId, userId: CREATOR, title: `perspace draft ${STAMP}` })
    const ordinaryDraft = await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId: ordinarySpaceId, userId: CREATOR, title: `perspace odraft ${STAMP}` })
    // The draft carries no `page#space` in the store.
    expect((await fgaClient.read({ object: `page:${draft.id}`, relation: 'space' })).tuples ?? []).toHaveLength(0)
    await expect(requireAssignmentAuthority(fgaClient, { sub: ADMIN, tenantId: pt.id, resourceType: 'page', resourceId: draft.id, capabilities: ['view'] }))
      .rejects.toMatchObject({ statusCode: 404 })
    await expect(requireAssignmentAuthority(fgaClient, { sub: ADMIN, tenantId: pt.id, resourceType: 'page', resourceId: ordinaryDraft.id, capabilities: ['view'] }))
      .resolves.toBeUndefined()
  })
})

describe('the boot reconciler marks a personal space made before the marker existed', () => {
  it('admin reach is back without the marker, and gone again after the reconcile (idempotent)', async () => {
    // The race above left one personal space in `race`. Removing its marker reproduces a
    // personal space created before the marker existed.
    const spaceId = (await personalSpacesIn(race.id))[0]!.id
    const owner = (await personalSpacesIn(race.id)).find((r) => r.id === spaceId)!.personal_owner_sub
    const otherAdmin = owner === ADMIN ? ADMIN2 : ADMIN
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'personal', object: `space:${spaceId}` }])
    expect(await check(fgaClient, `user:${otherAdmin}`, 'view', { type: 'space', id: spaceId })).toBe(true)

    const first = await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(first.marked).toBeGreaterThanOrEqual(1)
    expect(await check(fgaClient, `user:${otherAdmin}`, 'view', { type: 'space', id: spaceId })).toBe(false)
    expect(await check(fgaClient, `user:${owner}`, 'view', { type: 'space', id: spaceId })).toBe(true)
    const second = await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(second.scanned).toBeGreaterThanOrEqual(1)
    expect(second.marked).toBe(0)
  }, 60_000)
})

describe('the marker reconciler survives a failure and does not trust the marker alone', () => {
  // The permission store, except that writes naming `failOn` throw: one unit failing mid-pass.
  const failingOn = (failOn: string) => new Proxy(fgaClient, {
    get(target, prop, receiver) {
      if (prop === 'write') {
        return async (body: { writes?: { object: string }[] }, ...rest: unknown[]) => {
          if (body.writes?.some((w) => w.object === failOn)) throw new Error(`injected write failure on ${failOn}`)
          return (target.write as (...a: unknown[]) => unknown).call(target, body, ...rest)
        }
      }
      const v = Reflect.get(target, prop, receiver)
      return typeof v === 'function' ? v.bind(target) : v
    },
  }) as typeof fgaClient
  const hasMarker = async (object: string) =>
    ((await fgaClient.read({ user: 'user:*', relation: 'personal', object })).tuples ?? []).length > 0

  it('a marker written without its reindex is reindexed on the next pass', async () => {
    // As after a lost transaction: the marker is written but the reindex never queued.
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(true)
    await admin`UPDATE spaces SET personal_reindexed_at = NULL WHERE id = ${personalSpaceId}`
    const r = await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(r.reindexed).toBeGreaterThanOrEqual(1)
    const [row] = await admin<{ at: Date | null }[]>`SELECT personal_reindexed_at AS at FROM spaces WHERE id = ${personalSpaceId}`
    expect(row!.at).not.toBeNull()
    // The next pass leaves it alone.
    await reconcilePersonalSpaceMarkers(fgaClient, driver)
    const [after] = await admin<{ at: Date | null }[]>`SELECT personal_reindexed_at AS at FROM spaces WHERE id = ${personalSpaceId}`
    expect(after!.at).toEqual(row!.at)
  }, 60_000)

  it('keeps going past a failing space or template, and the next pass finishes', async () => {
    const a = (await saveTemplate(db, fgaClient, { tenantId: pt.id, userId: CREATOR, fromPageId: pageId, name: `perspace-fa-${STAMP}`, scope: 'personal' })).id
    const b = (await saveTemplate(db, fgaClient, { tenantId: pt.id, userId: CREATOR, fromPageId: pageId, name: `perspace-fb-${STAMP}`, scope: 'personal' })).id
    await deleteTuples(fgaClient, [a, b].map((id) => ({ user: 'user:*', relation: 'personal', object: `template:${id}` })))
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'personal', object: `space:${personalSpaceId}` }])

    // Spaces are walked before templates in a workspace: the space failing must not cost the templates.
    const r = await reconcilePersonalSpaceMarkers(failingOn(`space:${personalSpaceId}`), driver)
    expect(r.failed).toBeGreaterThanOrEqual(1)
    expect(r.unmarked).toBeGreaterThanOrEqual(1)
    expect(r.unindexed).toBeGreaterThanOrEqual(1)
    expect(formatMarkerReconcile(r)).toMatch(/failed=[1-9]\d* unmarked=[1-9]\d* unindexed=[1-9]\d*/)
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(false)
    expect(await hasMarker(`template:${a}`)).toBe(true)
    expect(await hasMarker(`template:${b}`)).toBe(true)

    // A failing template is counted as well, not only captured.
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'personal', object: `template:${a}` }])
    const t = await reconcilePersonalSpaceMarkers(failingOn(`template:${a}`), driver)
    expect(t.failed).toBeGreaterThanOrEqual(1)
    expect(t.unmarked).toBeGreaterThanOrEqual(1)
    expect(await hasMarker(`template:${a}`)).toBe(false)

    await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(await hasMarker(`template:${a}`)).toBe(true)
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(true)
  }, 60_000)

  it('a failing personal space is counted and the next space is still marked', async () => {
    // Two personal spaces without the marker in two workspaces. The first one's write fails.
    const raceSpace = (await personalSpacesIn(race.id))[0]!.id
    await deleteTuples(fgaClient, [personalSpaceId, raceSpace].map((id) => ({ user: 'user:*', relation: 'personal', object: `space:${id}` })))
    const r = await reconcilePersonalSpaceMarkers(failingOn(`space:${personalSpaceId}`), driver)
    expect(r.failed).toBeGreaterThanOrEqual(1)
    expect(r.unmarked).toBeGreaterThanOrEqual(1)
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(false)
    expect(await hasMarker(`space:${raceSpace}`)).toBe(true)
    await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(true)
  }, 60_000)

  it('a marker another replica wrote counts as written (replicas converge)', async () => {
    // Simulates a second replica marking the space between this pass's read and write.
    const stale = new Proxy(fgaClient, {
      get(target, prop, receiver) {
        if (prop === 'read') {
          return async (body: { user?: string; object?: string; relation?: string }, ...rest: unknown[]) => {
            if (body.user === 'user:*' && body.relation === 'personal' && body.object === 'space:') return { tuples: [], continuation_token: '' }
            return (target.read as (...a: unknown[]) => unknown).call(target, body, ...rest)
          }
        }
        const v = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    }) as typeof fgaClient
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(true)
    await admin`UPDATE spaces SET personal_reindexed_at = NULL WHERE id = ${personalSpaceId}`
    await reconcilePersonalSpaceMarkers(stale, driver)
    const [row] = await admin<{ at: Date | null }[]>`SELECT personal_reindexed_at AS at FROM spaces WHERE id = ${personalSpaceId}`
    expect(row!.at, 'the reindex still ran after the "already exists" answer').not.toBeNull()
  }, 60_000)

  it('runs again on its timer, and says so with a warning while something is left', async () => {
    await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'personal', object: `space:${personalSpaceId}` }])
    const warnings: string[] = []
    const stop = startPersonalSpaceMarkerReconcile(failingOn(`space:${personalSpaceId}`), driver, () => {}, (m) => warnings.push(m), 200)
    try {
      await expect.poll(() => warnings.length, { timeout: 30_000, interval: 100 }).toBeGreaterThanOrEqual(2)
    } finally { stop() }
    expect(warnings[0]).toMatch(/failed=[1-9]\d* unmarked=[1-9]\d*/)
    await reconcilePersonalSpaceMarkers(fgaClient, driver)
    expect(await hasMarker(`space:${personalSpaceId}`)).toBe(true)
  }, 60_000)
})

// Runs last because the share below gives the admin a view grant.
describe("the owner's share", () => {
  it("still honors the owner's explicit share, so a view grant makes it visible to that admin", async () => {
    await grantSpaceAccess(db, fgaClient, driver, { spaceId: personalSpaceId, tenantId: pt.id, userId: CREATOR, grantee: `user:${ADMIN}`, capability: 'view' })
    expect((await listAllSpaces(db, fgaClient, ADMIN, pt.id)).map((s) => s.id)).toContain(personalSpaceId)
    expect(await check(fgaClient, `user:${ADMIN}`, 'view', { type: 'page', id: pageId })).toBe(true)
    // Sharing still refuses public and guest principals (private pages cannot be public).
    await expect(grantSpaceAccess(db, fgaClient, driver, { spaceId: personalSpaceId, tenantId: pt.id, userId: CREATOR, grantee: 'user:*', capability: 'view' }))
      .rejects.toMatchObject({ statusCode: 400 })
  })
})
