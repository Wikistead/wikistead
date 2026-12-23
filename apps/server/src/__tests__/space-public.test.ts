// The cross-tenant case grants in FGA on purpose, so that RLS is what refuses.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { createSpace, deleteSpace, setSpacePublic, unsetSpacePublic, isSpacePublic } from '../routes/spaces.js'
import { createPage, setPagePrivate, setPagePublic } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'team', isolation: 'logical' }) as Tenant // team plan includes auditLog
const MEMBER = 'spublic-member'     // space viewer_member: can view, cannot toggle
const STRANGER = 'spublic-stranger' // no grants: same 403
const TADMIN = 'spublic-admin'      // tenant admin: manager via `admin from tenant`
const GUEST_LINK = 'spublic-link'   // space share-link guest

let app: FastifyInstance
let pt: PrivateTenant
let db: TenantDb, spaceId: string, pubPage: string, draftPage: string, privPage: string
let templateId: string
let acmeSpace: string
let extraTuples: { user: string; relation: string; object: string }[] = []

beforeAll(async () => {
  await driver.ensureIndex()
  app = await buildApp()
  await app.ready()
  // A private tenant, since many files write tenant_dev's settings row. `tenant_acme` is the second
  // tenant for the cross-tenant case. Its settings are not written.
  pt = await privateTenant(admin, 'tspublic', { plan: 'team' })
  db = await acquireTenantDb(asTenant(pt.id))
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'team', name: 'spublic-space' })).id
  pubPage = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'SP Pub' })).id
  draftPage = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'SP Draft' })).id
  privPage = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'SP Priv' })).id
  await admin`UPDATE pages SET published_at = now(), published_md = 'body' WHERE id IN (${pubPage}, ${privPage})`
  await setPagePrivate(db, fgaClient, driver, { pageId: privPage, tenantId: pt.id, userId: 'dev-user' }) // private markers
  // A space-scoped template, which a public space must not expose.
  const [tpl] = await admin<{ id: string }[]>`
    INSERT INTO templates (tenant_id, name, body_md, scope, space_id, created_by)
    VALUES (${pt.id}, 'spublic-tpl', '# t', 'space', ${spaceId}, 'user:dev-user') RETURNING id`
  templateId = tpl!.id
  // A space in another tenant where dev-user has a manager grant, so only RLS prevents the wildcard write.
  const [acme] = await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES ('spublic-acme-space', 'tenant_acme', 'spublic acme') ON CONFLICT (id) DO NOTHING RETURNING id`
  acmeSpace = acme?.id ?? 'spublic-acme-space'
  extraTuples = [
    // published via SQL, so write page#space explicitly
    { user: `space:${spaceId}`, relation: 'space', object: `page:${pubPage}` },
    { user: `space:${spaceId}`, relation: 'space', object: `page:${privPage}` },
    { user: `tenant:${pt.id}`, relation: 'tenant', object: `template:${templateId}` },
    { user: `space:${spaceId}`, relation: 'space', object: `template:${templateId}` },
    { user: `user:${MEMBER}`, relation: 'viewer_member', object: `space:${spaceId}` },
    { user: `user:${TADMIN}`, relation: 'admin', object: `tenant:${pt.id}` },
    { user: `share_link:${GUEST_LINK}`, relation: 'viewer', object: `space:${spaceId}` },
    { user: 'user:dev-user', relation: 'manager', object: `space:${acmeSpace}` },
  ]
  await writeTuples(fgaClient, extraTuples)
  // Tenant switch on for the route tests (some tests change it).
  await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, true) ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true`
}, 60_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, extraTuples).catch(() => {})
  await admin`DELETE FROM templates WHERE id = ${templateId}`.catch(() => {})
  for (const id of [pubPage, draftPage, privPage]) {
    await driver.deleteDoc(id).catch(() => {})
    await admin`DELETE FROM search_outbox WHERE page_id = ${id}`.catch(() => {})
    await admin`DELETE FROM pages WHERE id = ${id}`.catch(() => {})
  }
  await admin`DELETE FROM audit_log WHERE tenant_id = ${pt.id} AND target = ${`space:${spaceId}`}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${acmeSpace}`.catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await db.release(); await admin.end(); await valkey.quit(); await pool.end()
}, 60_000)

const ANON = 'user:anonymous'
const anonSees = (type: 'page' | 'space', id: string) => checkRelation(fgaClient, ANON, type === 'space' ? 'viewer' : 'view', { type, id })

describe('write gate', () => {
  it('refuses a viewer_member and a stranger with the same 403', async () => {
    await expect(setSpacePublic(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: MEMBER }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(setSpacePublic(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: STRANGER }))
      .rejects.toMatchObject({ statusCode: 403 })
    expect(await anonSees('space', spaceId)).toBe(false)
  })

  it('refuses cross-tenant with 403 even with an FGA manager grant', async () => {
    // requireSpaceManage passes, so the in-tenant row check must refuse.
    await expect(setSpacePublic(db, fgaClient, driver, { spaceId: acmeSpace, tenantId: pt.id, userId: 'dev-user' }))
      .rejects.toMatchObject({ statusCode: 403 })
    expect(await anonSees('space', acmeSpace)).toBe(false)
  })

  it('returns 403 while the tenant switch is off and works when on', async () => {
    const sid = await createSession(valkey, { tenantId: pt.id, sub: 'dev-user', role: 'admin' })
    const H = { host: `${pt.slug}.localhost`, cookie: `${SESSION_COOKIE}=${sid}` }
    await admin`UPDATE tenant_settings SET public_enabled = false WHERE tenant_id = ${pt.id}`
    expect((await app.inject({ method: 'POST', url: `/spaces/${spaceId}/public-access`, headers: H })).statusCode).toBe(403)
    await admin`UPDATE tenant_settings SET public_enabled = true WHERE tenant_id = ${pt.id}`
    expect((await app.inject({ method: 'POST', url: `/spaces/${spaceId}/public-access`, headers: H })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: `/spaces/${spaceId}/public-access`, headers: H })).json()).toEqual({ public: true })
    // reset to non-public for the tests below
    expect((await app.inject({ method: 'DELETE', url: `/spaces/${spaceId}/public-access`, headers: H })).statusCode).toBe(204)
  })
})

describe('exposure is public, published and non-private pages', () => {
  it('lets a tenant admin toggle and writes grant, noindex and outbox rows', async () => {
    // createPage and publishPage enqueue their own rows, which may not be drained yet on a busy stack;
    // clear them so the query sees only the toggle's rows.
    await admin`DELETE FROM search_outbox WHERE page_id IN (${pubPage}, ${draftPage}, ${privPage})`
    await setSpacePublic(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: TADMIN, plan: 'team' })
    expect(await isSpacePublic(fgaClient, { spaceId, userId: 'dev-user' })).toBe(true)
    const [s] = await admin<{ noindex: boolean }[]>`SELECT noindex FROM spaces WHERE id = ${spaceId}`
    expect(s!.noindex).toBe(true) // same transaction
    // reindex jobs enqueued in the transaction for published pages only
    const outbox = await admin<{ page_id: string }[]>`SELECT page_id FROM search_outbox WHERE page_id IN (${pubPage}, ${draftPage}, ${privPage})`
    const enqueued = outbox.map((o) => o.page_id)
    expect(enqueued).toContain(pubPage)
    expect(enqueued).toContain(privPage) // published, and the doc builder marks it non-public
    expect(enqueued).not.toContain(draftPage) // a draft has no search doc to update
  })

  it('anonymous users see the published page but not the private page or draft', async () => {
    expect(await anonSees('page', pubPage)).toBe(true)
    expect(await anonSees('page', privPage)).toBe(false) // the private marker removes viewer-from-space
    expect(await anonSees('page', draftPage)).toBe(false) // no page#space link (unpublished)
  })

  it('hides the private page from a space share-link guest', async () => {
    const subject = `share_link:${GUEST_LINK}`
    expect(await check(fgaClient, subject, 'view', { type: 'page', id: pubPage })).toBe(true)
    expect(await check(fgaClient, subject, 'view', { type: 'page', id: privPage })).toBe(false)
  })

  it('does not expose space templates to anonymous users or guests', async () => {
    // template is not a ResourceRef type, so use the raw check as templates.ts does.
    const tplView = (user: string) =>
      fgaClient.check({ user, relation: 'view', object: `template:${templateId}` }).then((r) => r.allowed ?? false)
    expect(await tplView(ANON)).toBe(false)
    expect(await tplView(`share_link:${GUEST_LINK}`)).toBe(false)
    // a space member (viewer_member) still can
    expect(await tplView(`user:${MEMBER}`)).toBe(true)
  })

  it('the public tree route serves the published page only, with X-Robots-Tag: noindex', async () => {
    const res = await app.inject({ method: 'GET', url: `/public/spaces/${spaceId}/pages`, headers: { host: `${pt.slug}.localhost` } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-robots-tag']).toBe('noindex') // from the space flag
    const ids = JSON.stringify(res.json())
    expect(ids).toContain(pubPage)
    expect(ids).not.toContain(privPage)
    expect(ids).not.toContain(draftPage)
  })

  it('applies the space noindex to the public page route', async () => {
    const [p] = await admin<{ noindex: boolean }[]>`SELECT noindex FROM pages WHERE id = ${pubPage}`
    expect(p!.noindex).toBe(false)
    const res = await app.inject({ method: 'GET', url: `/public/pages/${pubPage}`, headers: { host: `${pt.slug}.localhost` } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-robots-tag']).toBe('noindex') // OR'd with the space flag
  })
})

describe('unset', () => {
  it('hides the tree (404) but keeps per-page public grants', async () => {
    await setPagePublic(db, fgaClient, driver, { pageId: pubPage, tenantId: pt.id, userId: 'dev-user' }) // per-page public grant
    await unsetSpacePublic(db, fgaClient, driver, { spaceId, tenantId: pt.id, userId: 'dev-user', plan: 'team' })
    expect(await isSpacePublic(fgaClient, { spaceId, userId: 'dev-user' })).toBe(false)
    const res = await app.inject({ method: 'GET', url: `/public/spaces/${spaceId}/pages`, headers: { host: `${pt.slug}.localhost` } })
    expect(res.statusCode).toBe(404) // the space is no longer public
    expect(await anonSees('page', pubPage)).toBe(true) // the per-page grant survived
  })
})
