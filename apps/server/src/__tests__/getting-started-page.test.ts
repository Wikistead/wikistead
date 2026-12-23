import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient, writeTuples, check } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { TenantRegistry } from '../db/registry.js'
import { establishMemberSession } from '../auth/session.js'
import { deletePage, createPage } from '../routes/pages.js'
import { createSpace } from '../routes/spaces.js'
import { seedGettingStartedPage, gettingStartedCopy } from '../onboarding/getting-started.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const MEMBER = `gs-member-${STAMP}`

let app: FastifyInstance
const tenants: PrivateTenant[] = []
const dbs: TenantDb[] = []

async function fresh(slug: string, opts: { lang?: string } = {}) {
  const pt = await privateTenant(admin, slug)
  tenants.push(pt)
  await admin`DELETE FROM pages WHERE tenant_id = ${pt.id}`
  await admin`DELETE FROM spaces WHERE tenant_id = ${pt.id}`
  if (opts.lang) {
    await admin`INSERT INTO tenant_settings (tenant_id, default_lang) VALUES (${pt.id}, ${opts.lang})
                ON CONFLICT (tenant_id) DO UPDATE SET default_lang = EXCLUDED.default_lang`
  }
  const tenant = (await new TenantRegistry(pool).findBySlug(slug))!
  const db = await acquireTenantDb(tenant)
  dbs.push(db)
  const signIn = (sub: string, name = 'Dev') =>
    establishMemberSession({ db, fga: fgaClient, valkey: app.valkey, searchDriver: app.searchDriver },
      { id: pt.id, plan: tenant.plan, seatQuantity: null }, { sub, email: `${sub}@x.test`, name })
  return { pt, db, tenant, signIn }
}
const pagesOf = (tenantId: string) =>
  admin<{ id: string; title: string; space_id: string; created_by: string; published_at: Date | null }[]>`
    SELECT id, title, space_id, created_by, NULL::timestamptz AS published_at FROM pages WHERE tenant_id = ${tenantId}`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
}, 60_000)
afterAll(async () => {
  for (const db of dbs) await db.release()
  for (const pt of tenants) await pt.dispose().catch(() => {})
  await app.close()
  await pool.end()
  await admin.end()
}, 60_000)

describe('the Getting started page', () => {
  it('the first admin sign-in creates one English draft in their personal space', async () => {
    const t = await fresh('tgsa')
    await t.signIn('dev-user')
    const pages = await pagesOf(t.pt.id)
    expect(pages).toHaveLength(1)
    expect(pages[0]!.title).toBe('Getting started')
    expect(pages[0]!.created_by).toBe('dev-user')
    const [space] = await admin<{ personal_owner_sub: string | null }[]>`SELECT personal_owner_sub FROM spaces WHERE id = ${pages[0]!.space_id}`
    expect(space!.personal_owner_sub, 'it lives in the creator\'s first space').toBe('dev-user')
    // The seeded Y.Text is the page's Markdown.
    const [doc] = await admin<{ ydoc: Buffer }[]>`SELECT ydoc FROM pages WHERE id = ${pages[0]!.id}`
    const Y = await import('yjs')
    const d = new Y.Doc(); Y.applyUpdate(d, new Uint8Array(doc!.ydoc))
    const md = d.getText('content').toString()
    expect(md).toBe(gettingStartedCopy('en').body)
    expect(md, 'plain CommonMark/GFM: no directives or macros').not.toMatch(/^:::|^```(?!$)/m)
  })

  it('is written in the workspace language and others read the English page', async () => {
    const t = await fresh('tgsb', { lang: 'ja' })
    await t.signIn('dev-user')
    expect((await pagesOf(t.pt.id)).map((p) => p.title)).toEqual(['はじめに'])
    expect(gettingStartedCopy('de').title).toBe('Getting started')
    expect(gettingStartedCopy('ja').title).toBe('はじめに')
  })

  it('is created once and later sign-ins and members add nothing', async () => {
    const t = await fresh('tgsc')
    await t.signIn('dev-user')
    await t.signIn('dev-user')
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${t.pt.id}, ${MEMBER}, ${`${MEMBER}@x.test`}, 'admin') ON CONFLICT DO NOTHING`
    await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${t.pt.id}` }])
    await t.signIn(MEMBER, 'Second admin')
    expect(await pagesOf(t.pt.id)).toHaveLength(1)
  })

  it('does not come back after it is deleted', async () => {
    const t = await fresh('tgsd')
    await t.signIn('dev-user')
    const [p] = await pagesOf(t.pt.id)
    await deletePage(t.db, fgaClient, app.searchDriver, { pageId: p!.id, userId: 'dev-user' })
    await admin`DELETE FROM pages WHERE id = ${p!.id}`
    await t.signIn('dev-user')
    expect(await pagesOf(t.pt.id)).toHaveLength(0)
  })

  it('is visible to its creator only, so another workspace member cannot view it', async () => {
    const t = await fresh('tgse')
    await t.signIn('dev-user')
    const [p] = await pagesOf(t.pt.id)
    await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${t.pt.id}` }])
    expect(await check(fgaClient, 'user:dev-user', 'view', { type: 'page', id: p!.id })).toBe(true)
    expect(await check(fgaClient, `user:${MEMBER}`, 'view', { type: 'page', id: p!.id })).toBe(false)
    expect(await check(fgaClient, 'user:anyone-else', 'view', { type: 'page', id: p!.id })).toBe(false)
  })

  it('neither a first ordinary member sign-in nor a workspace with pages seeds it', async () => {
    const t = await fresh('tgsf')
    await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${t.pt.id} AND sub = 'dev-user'`
    await t.signIn('dev-user')
    expect(await pagesOf(t.pt.id), 'not an administrator').toHaveLength(0)

    const g = await fresh('tgsg')
    const space = await createSpace(g.db, fgaClient, { tenantId: g.pt.id, userId: 'dev-user', plan: g.tenant.plan, name: 'Existing' })
    await createPage(g.db, fgaClient, app.searchDriver, { tenantId: g.pt.id, spaceId: space.id, userId: 'dev-user', title: 'Already here' })
    await g.signIn('dev-user')
    expect((await pagesOf(g.pt.id)).map((p) => p.title), 'an existing workspace never gets one retroactively').toEqual(['Already here'])
  })

  it('concurrent seeders create exactly one page and use no other quota', async () => {
    const t = await fresh('tgsh')
    const space = await createSpace(t.db, fgaClient, { tenantId: t.pt.id, userId: 'dev-user', plan: t.tenant.plan, name: 'Personal', personal: true })
    const args = { tenantId: t.pt.id, spaceId: space.id, userId: 'dev-user', lang: 'en' as const }
    // A TenantDb holds one connection, so racers need one each.
    const racers = await Promise.all([1, 2, 3].map(() => acquireTenantDb(t.tenant)))
    dbs.push(...racers)
    const results = await Promise.all(racers.map((db) => seedGettingStartedPage(db, fgaClient, app.searchDriver, args)))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await pagesOf(t.pt.id)).toHaveLength(1)
    const [shared] = await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM spaces WHERE tenant_id = ${t.pt.id} AND personal_owner_sub IS NULL`
    expect(shared!.n, 'no shared space was created').toBe('0')
  })

  it("seeding one tenant leaves other tenants' pages alone", async () => {
    const a = await fresh('tgsi')
    const b = await fresh('tgsj')
    await a.signIn('dev-user')
    expect(await pagesOf(a.pt.id)).toHaveLength(1)
    expect(await pagesOf(b.pt.id)).toHaveLength(0)
  })
})
