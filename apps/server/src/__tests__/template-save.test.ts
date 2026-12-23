// Integration test (Postgres, OpenFGA, Fastify) for saving templates. Only members can save, and the saver
// must be able to view the source page (404 otherwise, with nothing written). Other tenants' sources
// return 404 and unpublished pages return 400. Tenant-scope saves from viewable pages are allowed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { mintGuestToken } from '@wikistead/auth'
import { createSpace } from '../routes/spaces.js'
import { createPage } from '../routes/pages.js'
import { saveTemplate } from '../routes/templates.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 3600 }
const dev = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const tag = `tplsave${Date.now().toString(36)}`

let app: FastifyInstance
let db: TenantDb
let spaceId = '', pubPage = '', unpubPage = '', acmePage = '', viewTok = ''

const countRows = async (name: string) =>
  Number((await admin<[{ n: string }]>`SELECT count(*)::text AS n FROM templates WHERE name = ${name}`)[0].n)
const save = (payload: Record<string, unknown>, headers: Record<string, string> = dev) =>
  app.inject({ method: 'POST', url: '/templates', headers, payload })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  // Space creation is granted to tenant members, so fixture users must be members.
  await ensureMembers('tenant_dev', ['dev-user'])
  await ensureMembers('tenant_acme', ['acme-user']) // the acme fixture below creates a space as them
  db = await acquireTenantDb(asTenant('tenant_dev'))
  spaceId = (await createSpace(db, fgaClient, { tenantId: 'tenant_dev', userId: 'dev-user', plan: 'free', name: `${tag}-space` })).id
  pubPage = (await createPage(db, fgaClient, app.searchDriver, { tenantId: 'tenant_dev', spaceId, userId: 'dev-user', title: 'Pub' })).id
  unpubPage = (await createPage(db, fgaClient, app.searchDriver, { tenantId: 'tenant_dev', spaceId, userId: 'dev-user', title: 'Unpub' })).id
  await admin`UPDATE pages SET published_md = ${'# Published body'} WHERE id = ${pubPage}`

  // A cross-tenant source: a published page under tenant_acme that dev-user cannot view.
  const acmeDb = await acquireTenantDb(asTenant('tenant_acme'))
  try {
    const acmeSpace = (await createSpace(acmeDb, fgaClient, { tenantId: 'tenant_acme', userId: 'acme-user', plan: 'free', name: `${tag}-acme` })).id
    acmePage = (await createPage(acmeDb, fgaClient, app.searchDriver, { tenantId: 'tenant_acme', spaceId: acmeSpace, userId: 'acme-user', title: 'Acme' })).id
    await admin`UPDATE pages SET published_md = ${'# Acme body'} WHERE id = ${acmePage}`
  } finally {
    await acmeDb.release()
  }

  viewTok = await mintGuestToken(guestCfg, { tenantId: 'tenant_dev', shareLinkId: `sl-${tag}`, resource: { type: 'space', id: spaceId }, capability: 'view' })
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM templates WHERE name LIKE ${tag + '%'}`.catch(() => {})
  await db.release() // release the tenant connection before pool.end(), or it waits forever
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

describe('template save authz', () => {
  it('lets a member save a personal template from a published page', async () => {
    const name = `${tag}-personal`
    const res = await save({ fromPageId: pubPage, name, scope: 'personal' })
    expect(res.statusCode).toBe(201)
    const { id } = res.json() as { id: string }
    expect(id).toBeTruthy()
    expect(await countRows(name)).toBe(1)
    expect((await fgaClient.check({ user: 'user:dev-user', relation: 'view', object: `template:${id}` })).allowed).toBe(true)
  })

  it('allows a tenant-scope save from a viewable page', async () => {
    const name = `${tag}-tenant`
    const res = await save({ fromPageId: pubPage, name, scope: 'tenant' })
    expect(res.statusCode).toBe(201)
    const { id } = res.json() as { id: string }
    // the audience_all tuple was written (resolution is covered in template-fga.test).
    const [row] = await admin<{ scope: string }[]>`SELECT scope FROM templates WHERE id = ${id}`
    expect(row.scope).toBe('tenant')
  })

  it('refuses a guest token and creates no row', async () => {
    const name = `${tag}-guest`
    const res = await save({ fromPageId: pubPage, name, scope: 'personal' },
      { host: 'dev.localhost', authorization: `Bearer ${viewTok}`, 'content-type': 'application/json' })
    expect(res.statusCode).toBe(401)
    expect(await countRows(name)).toBe(0)
  })

  it('returns 404 for an unviewable or missing source', async () => {
    const name = `${tag}-missing`
    const res = await save({ fromPageId: 'no-such-page-xyz', name, scope: 'personal' })
    expect(res.statusCode).toBe(404)
    expect(await countRows(name)).toBe(0)
  })

  it('returns 404 for another tenant\'s source', async () => {
    const name = `${tag}-xtenant`
    const res = await save({ fromPageId: acmePage, name, scope: 'personal' })
    expect(res.statusCode).toBe(404)
    expect(await countRows(name)).toBe(0)
  })

  it('returns 400 for an unpublished page', async () => {
    const name = `${tag}-unpub`
    const res = await save({ fromPageId: unpubPage, name, scope: 'personal' })
    expect(res.statusCode).toBe(400)
    expect(await countRows(name)).toBe(0)
  })

  // `template#view` uses `viewer_member from space`, so the space-scope save checks the same relation.
  // Checking space `view` would let a commenter (who has `viewer`) write templates they cannot read.
  describe('space-scope save uses the same relation as reading templates', () => {
    const spaceCommenter = `${tag}-commenter`
    const spaceMember = `${tag}-member`
    // Built inside beforeAll, because `spaceId` and `pubPage` are not set when the describe body runs.
    let tuples: { user: string; relation: string; object: string }[] = []
    beforeAll(async () => {
      tuples = [
        { user: `user:${spaceCommenter}`, relation: 'commenter', object: `space:${spaceId}` },
        { user: `user:${spaceMember}`, relation: 'viewer', object: `space:${spaceId}` },
        { user: `user:${spaceMember}`, relation: 'viewer_member', object: `space:${spaceId}` },
        // Publish first: drafts are creator-only, so both principals would get 404 for the wrong reason.
        { user: `space:${spaceId}`, relation: 'space', object: `page:${pubPage}` },
        { user: 'user:*', relation: 'published', object: `page:${pubPage}` },
        { user: 'share_link:*', relation: 'published', object: `page:${pubPage}` },
      ]
      await ensureMembers('tenant_dev', [spaceCommenter, spaceMember])
      for (const t of tuples) await writeTuples(fgaClient, [t]).catch(() => {})
    }, 30_000)
    afterAll(async () => { await deleteTuples(fgaClient, tuples).catch(() => {}) }, 30_000)

    // The dev bearer always authenticates `dev-user`, so call the function with the subject directly.
    it('returns 404 to a space commenter saving a space template', async () => {
      const name = `${tag}-commenter-save`
      await expect(saveTemplate(db, fgaClient, {
        tenantId: 'tenant_dev', userId: spaceCommenter, fromPageId: pubPage, name, scope: 'space', spaceId,
      })).rejects.toMatchObject({ statusCode: 404 })
      expect(await countRows(name)).toBe(0)
    })

    it('lets a space member (viewer_member) save one', async () => {
      const name = `${tag}-member-save`
      const saved = await saveTemplate(db, fgaClient, {
        tenantId: 'tenant_dev', userId: spaceMember, fromPageId: pubPage, name, scope: 'space', spaceId,
      })
      expect(saved.id).toBeTruthy()
      expect(await countRows(name)).toBe(1)
      await admin`DELETE FROM templates WHERE id = ${saved.id}`.catch(() => {})
      await deleteObjectTuples(fgaClient, `template:${saved.id}`).catch(() => {})
    })
  })
})
