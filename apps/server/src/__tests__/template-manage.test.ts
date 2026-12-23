import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteObjectTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const devGet = { host: 'dev.localhost', authorization: 'Bearer dev-token' } // no content-type for bodyless GET/DELETE
const tag = `tplman${Date.now().toString(36)}`

let app: FastifyInstance
let db: TenantDb
let spaceId = '', pubPage = '', viewTok = ''

const save = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/templates', headers: dev, payload })
const canView = (u: string, id: string) => fgaClient.check({ user: u, relation: 'view', object: `template:${id}` }).then((r) => r.allowed ?? false)
const canManage = (u: string, id: string) => fgaClient.check({ user: u, relation: 'manage', object: `template:${id}` }).then((r) => r.allowed ?? false)

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant('tenant_dev'))
  spaceId = (await createSpace(db, fgaClient, { tenantId: 'tenant_dev', userId: 'dev-user', plan: 'free', name: `${tag}-space` })).id
  pubPage = (await createPage(db, fgaClient, app.searchDriver, { tenantId: 'tenant_dev', spaceId, userId: 'dev-user', title: `${tag}-src` })).id
  await admin`UPDATE pages SET published_md = ${'# body'} WHERE id = ${pubPage}`
  viewTok = await mintGuestToken(guestCfg, { tenantId: 'tenant_dev', shareLinkId: `sl-${tag}`, resource: { type: 'space', id: spaceId }, capability: 'view' })
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM templates WHERE name LIKE ${tag + '%'}`.catch(() => {})
  // Delete the source page and space so they do not show up in title-dictionary's creator titles.
  await admin`DELETE FROM revisions WHERE page_id = ${pubPage}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${pubPage}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: 'tenant_dev', spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

describe('template management authz', () => {
  it('supports member CRUD and leaves no tuples after delete', async () => {
    const created = await save({ fromPageId: pubPage, name: `${tag}-a`, scope: 'personal' })
    expect(created.statusCode).toBe(201)
    const id = (created.json() as { id: string }).id

    const list = await app.inject({ method: 'GET', url: '/templates', headers: devGet })
    expect(list.statusCode).toBe(200)
    expect((list.json() as { id: string }[]).some((t) => t.id === id)).toBe(true)

    const got = await app.inject({ method: 'GET', url: `/templates/${id}`, headers: devGet })
    expect(got.statusCode).toBe(200)
    expect((got.json() as { body: string }).body).toBe('# body')

    const renamed = await app.inject({ method: 'PATCH', url: `/templates/${id}`, headers: dev, payload: { name: `${tag}-renamed` } })
    expect(renamed.statusCode).toBe(204)
    const [row] = await admin<{ name: string }[]>`SELECT name FROM templates WHERE id = ${id}`
    expect(row.name).toBe(`${tag}-renamed`)

    // Owner (also a manager) may view/manage.
    expect(await canView('user:dev-user', id)).toBe(true)
    expect(await canManage('user:dev-user', id)).toBe(true)

    const del = await app.inject({ method: 'DELETE', url: `/templates/${id}`, headers: devGet })
    expect(del.statusCode).toBe(204)
    // The row and tuples are gone, so the id returns 404.
    expect((await app.inject({ method: 'GET', url: `/templates/${id}`, headers: devGet })).statusCode).toBe(404)
    expect(await canView('user:dev-user', id)).toBe(false)
  })

  it('refuses all operations to a guest token', async () => {
    const created = await save({ fromPageId: pubPage, name: `${tag}-guest`, scope: 'tenant' })
    const id = (created.json() as { id: string }).id
    const gh = { host: 'dev.localhost', authorization: `Bearer ${viewTok}`, 'content-type': 'application/json' }
    const ghGet = { host: 'dev.localhost', authorization: `Bearer ${viewTok}` }
    expect((await app.inject({ method: 'GET', url: '/templates', headers: ghGet })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: `/templates/${id}`, headers: ghGet })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PATCH', url: `/templates/${id}`, headers: gh, payload: { name: 'x' } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `/templates/${id}`, headers: ghGet })).statusCode).toBe(401)
    await admin`DELETE FROM templates WHERE id = ${id}`.catch(() => {})
    await deleteObjectTuples(fgaClient, `template:${id}`).catch(() => {})
  })

  it('returns 404 for a missing id', async () => {
    expect((await app.inject({ method: 'GET', url: '/templates/no-such-id', headers: devGet })).statusCode).toBe(404)
    expect((await app.inject({ method: 'PATCH', url: '/templates/no-such-id', headers: dev, payload: { name: 'x' } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: '/templates/no-such-id', headers: devGet })).statusCode).toBe(404)
  })

  // The template PlantUML render route uses the same authz as the page route.
  it('plantuml render returns 204, 400, 401 or 404 as for pages', async () => {
    const created = await save({ fromPageId: pubPage, name: `${tag}-puml`, scope: 'tenant' })
    const id = (created.json() as { id: string }).id
    const puml = { source: '@startuml\nA -> B\n@enduml' }
    // a viewer with no PLANTUML_RENDER_URL configured: 204, render as source.
    expect((await app.inject({ method: 'POST', url: `/templates/${id}/plantuml/render`, headers: dev, payload: puml })).statusCode).toBe(204)
    // a viewer with a missing or blank source: 400 (after the view check).
    expect((await app.inject({ method: 'POST', url: `/templates/${id}/plantuml/render`, headers: dev, payload: {} })).statusCode).toBe(400)
    // a guest token: 401 (members only, checked before authz).
    const gh = { host: 'dev.localhost', authorization: `Bearer ${viewTok}`, 'content-type': 'application/json' }
    expect((await app.inject({ method: 'POST', url: `/templates/${id}/plantuml/render`, headers: gh, payload: puml })).statusCode).toBe(401)
    // a missing or unviewable id: 404, never 403.
    expect((await app.inject({ method: 'POST', url: `/templates/no-such-id/plantuml/render`, headers: dev, payload: puml })).statusCode).toBe(404)
    await admin`DELETE FROM templates WHERE id = ${id}`.catch(() => {})
    await deleteObjectTuples(fgaClient, `template:${id}`).catch(() => {})
  })

  it('limits manage to the owner and view to the scope', async () => {
    // A tenant-scope template owned by OTHER: members can view but not manage, and non-members can do neither.
    const obj = `template:${tag}-scope`
    const tuples = [
      { user: 'user:tpl-other', relation: 'owner', object: obj },
      { user: 'tenant:tenant_dev', relation: 'tenant', object: obj },
      { user: 'tenant:tenant_dev', relation: 'audience_all', object: obj }, // tenant scope: all members can view
    ]
    await writeTuples(fgaClient, tuples)
    try {
      // dev-user's admin status depends on the seed, so only the owner and non-member cases are checked.
      expect(await canManage('user:tpl-other', `${tag}-scope`)).toBe(true)  // owner manages
      expect(await canManage('user:tpl-stranger', `${tag}-scope`)).toBe(false) // non-member: no manage
      expect(await canView('user:tpl-stranger', `${tag}-scope`)).toBe(false)   // non-member: no view
    } finally {
      await deleteObjectTuples(fgaClient, obj).catch(() => {})
    }
  })
})
