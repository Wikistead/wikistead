// At space scope every assignment sweeps the target's other manual rows, so their holdings are checked
// with or without `replace`. Page scope does not sweep.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { assignRoleInTx } from '../routes/roles.js'
import { createSpace, deleteSpace, grantSpaceAccess } from '../routes/spaces.js'
import { createPage, grantPageAccess } from '../routes/pages.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const AM = `assignceil-am-${STAMP}` // holds only manageAccess, through a custom role
const MOD = `assignceil-mod-${STAMP}` // built-in moderate row
const AM2 = `assignceil-am2-${STAMP}` // another holder of the roster verb
const VIEWER = `assignceil-viewer-${STAMP}` // holds view only
const SHARER = `assignceil-sharer-${STAMP}` // page share holder
const PMOD = `assignceil-pmod-${STAMP}` // page moderator
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let pt: PrivateTenant
let db: TenantDb
let spaceId: string, pageId: string
let viewRoleId: string, amRoleId: string
const extra: { user: string; relation: string; object: string }[] = []

const spaceRelationsOf = async (sub: string) => {
  const { tuples } = await fgaClient.read({ user: `user:${sub}`, object: `space:${spaceId}` })
  return (tuples ?? []).map((t) => t.key?.relation).sort()
}
const spaceRowsOf = async (sub: string) =>
  (await admin<{ what: string }[]>`
    SELECT COALESCE(role_id::text, builtin_capability) AS what FROM role_assignments
    WHERE resource_type = 'space' AND resource_id = ${spaceId} AND principal = ${`user:${sub}`}`).map((r) => r.what).sort()

async function sessionOf(sub: string): Promise<Record<string, string>> {
  const sid = await createSession(valkey, { tenantId: pt.id, sub })
  return { host: pt.H.host, 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${sid}` }
}
const assign = (headers: Record<string, string>, roleId: string, body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers, payload: JSON.stringify(body) })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'tassignceil', { plan: 'business' })
  db = await acquireTenantDb(asTenant(pt.id))
  for (const sub of [AM, MOD, AM2, VIEWER, SHARER, PMOD]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${sub}, ${`${sub}@tassignceil.test`}, 'member') ON CONFLICT DO NOTHING`
    extra.push({ user: `user:${sub}`, relation: 'member', object: `tenant:${pt.id}` })
  }
  await fgaClient.write({ writes: extra })
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: OWNER, plan: 'business', name: `assignceil-${STAMP}` })).id
  pageId = (await createPage(db, fgaClient, app.searchDriver, { tenantId: pt.id, spaceId, userId: OWNER, title: `assignceil-page-${STAMP}` })).id
  viewRoleId = randomUUID()
  amRoleId = randomUUID()
  await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES
    (${viewRoleId}, ${pt.id}, ${`assignceil-view-${STAMP}`}, ARRAY['view']::text[], 'resource'),
    (${amRoleId}, ${pt.id}, ${`assignceil-verb-${STAMP}`}, ARRAY['manageAccess']::text[], 'resource')`
  for (const holder of [AM, AM2]) {
    await assignRoleInTx(db, fgaClient, app.searchDriver, {
      tenant: { id: pt.id, plan: 'business' }, roleId: amRoleId, capabilities: ['manageAccess'],
      resourceType: 'space', resourceId: spaceId, principal: `user:${holder}`, actorSub: OWNER,
    })
  }
  await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: pt.id, userId: OWNER, grantee: `user:${MOD}`, capability: 'moderate', plan: 'business' })
  await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: pt.id, userId: OWNER, grantee: `user:${VIEWER}`, capability: 'view', plan: 'business' })
  await grantPageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: pt.id, userId: OWNER, grantee: `user:${SHARER}`, relation: 'share', plan: 'business' })
  await grantPageAccess(db, fgaClient, app.searchDriver, { pageId, tenantId: pt.id, userId: OWNER, grantee: `user:${PMOD}`, relation: 'moderate', plan: 'business' })
}, 120_000)

afterAll(async () => {
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: pt.id, spaceId, userId: OWNER }).catch(() => {})
  await deleteTuples(fgaClient, extra).catch(() => {})
  await db.release()
  await pt.dispose()
  await app.close()
  await valkey.quit()
  await admin.end()
  await pool.end()
}, 60_000)

describe('an access manager cannot sweep away an admin-class role', () => {
  it.each([
    // Rows are a thunk because the role id exists only after beforeAll.
    ['a moderator', MOD, () => ['moderate']],
    ['another holder of the roster verb', AM2, () => [amRoleId]],
  ] as const)('%s keeps their role, with replace off and on', async (_label, target, expectedRows) => {
    const rowsBefore = expectedRows()
    const relsBefore = await spaceRelationsOf(target)
    expect(await spaceRowsOf(target), 'the target holds the admin-class row').toEqual([...rowsBefore].sort())
    const am = await sessionOf(AM)
    for (const replace of [false, true]) {
      const res = await assign(am, viewRoleId, { resourceType: 'space', resourceId: spaceId, principal: `user:${target}`, replace })
      expect(res.statusCode, `replace=${replace}: ${res.body}`).toBe(403)
    }
    expect(await spaceRowsOf(target), 'no row was swept').toEqual([...rowsBefore].sort())
    expect(await spaceRelationsOf(target), 'no tuple was swept').toEqual(relsBefore)
  }, 120_000)
})

describe('an access manager can still change a viewer', () => {
  it('moves a viewer onto the view role without replace', async () => {
    const res = await assign(await sessionOf(AM), viewRoleId, { resourceType: 'space', resourceId: spaceId, principal: `user:${VIEWER}` })
    expect(res.statusCode, res.body).toBe(201)
    expect(await spaceRowsOf(VIEWER)).toEqual([viewRoleId])
  }, 120_000)
})

describe('tenant admins are not limited by the ceiling', () => {
  it('lets the admin move a moderator onto a view role', async () => {
    const MOD2 = `assignceil-mod2-${STAMP}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${MOD2}, ${`${MOD2}@tassignceil.test`}, 'member') ON CONFLICT DO NOTHING`
    const member = { user: `user:${MOD2}`, relation: 'member', object: `tenant:${pt.id}` }
    await fgaClient.write({ writes: [member] })
    extra.push(member)
    await grantSpaceAccess(db, fgaClient, app.searchDriver, { spaceId, tenantId: pt.id, userId: OWNER, grantee: `user:${MOD2}`, capability: 'moderate', plan: 'business' })
    const res = await assign(pt.H, viewRoleId, { resourceType: 'space', resourceId: spaceId, principal: `user:${MOD2}` })
    expect(res.statusCode, res.body).toBe(201)
    expect(await spaceRowsOf(MOD2)).toEqual([viewRoleId])
    expect(await check(fgaClient, `user:${MOD2}`, 'moderate', { type: 'space', id: spaceId })).toBe(false)
  }, 120_000)
})

describe('page-scope assignment only adds', () => {
  it("leaves a page moderator's row in place", async () => {
    const res = await assign(await sessionOf(SHARER), viewRoleId, { resourceType: 'page', resourceId: pageId, principal: `user:${PMOD}` })
    expect(res.statusCode, res.body).toBe(201)
    const rows = (await admin<{ what: string }[]>`
      SELECT COALESCE(role_id::text, builtin_capability) AS what FROM role_assignments
      WHERE resource_type = 'page' AND resource_id = ${pageId} AND principal = ${`user:${PMOD}`}`).map((r) => r.what).sort()
    expect(rows).toEqual(['moderate', viewRoleId].sort())
    expect(await check(fgaClient, `user:${PMOD}`, 'moderate', { type: 'page', id: pageId })).toBe(true)
  }, 120_000)
})
