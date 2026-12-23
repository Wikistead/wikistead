// Space managers get 404 too, so the existence of public spaces is not revealed. The public wildcard
// lives in the shared OpenFGA store, so tenant scoping is checked here.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace, setSpacePublic, unsetSpacePublic, listAdminPublicSpaces } from '../routes/spaces.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'team', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const MEMBER = `pubsp-member-${STAMP}`
const MANAGER = `pubsp-manager-${STAMP}`

let app: FastifyInstance
let a: PrivateTenant, b: PrivateTenant, dbA: TenantDb, dbB: TenantDb
let pubA: string, privA: string, pubB: string
const NAME_PUB_A = `pubsp-a-public-${STAMP}`
const NAME_PRIV_A = `pubsp-a-private-${STAMP}`
const NAME_PUB_B = `pubsp-b-public-${STAMP}`

const session = async (tenantId: string, slug: string, sub: string) => ({
  host: `${slug}.localhost`,
  cookie: `${SESSION_COOKIE}=${await createSession(valkey, { tenantId, sub, role: 'member' })}`,
})
const managerTuple = () => ({ user: `user:${MANAGER}`, relation: 'manager', object: `space:${pubA}` })

beforeAll(async () => {
  await driver.ensureIndex()
  a = await privateTenant(admin, 'tpubspa', { plan: 'team' })
  b = await privateTenant(admin, 'tpubspb', { plan: 'team' })
  dbA = await acquireTenantDb(asTenant(a.id))
  dbB = await acquireTenantDb(asTenant(b.id))
  pubA = (await createSpace(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', plan: 'team', name: NAME_PUB_A })).id
  privA = (await createSpace(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', plan: 'team', name: NAME_PRIV_A })).id
  pubB = (await createSpace(dbB, fgaClient, { tenantId: b.id, userId: 'dev-user', plan: 'team', name: NAME_PUB_B })).id
  await setSpacePublic(dbA, fgaClient, driver, { spaceId: pubA, tenantId: a.id, userId: 'dev-user' })
  await setSpacePublic(dbB, fgaClient, driver, { spaceId: pubB, tenantId: b.id, userId: 'dev-user' })
  await seatMembers(admin, a.id, [MEMBER, MANAGER])
  await ensureMembers(a.id, [MEMBER, MANAGER])
  await writeTuples(fgaClient, [managerTuple()])
  app = await buildApp()
  await app.ready()
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [managerTuple()]).catch(() => {})
  await deleteTuples(fgaClient, memberTuples(a.id, [MEMBER, MANAGER])).catch(() => {})
  await unseatMembers(admin, a.id, [MEMBER, MANAGER]).catch(() => {})
  for (const [db, tenantId, spaceId] of [[dbA, a.id, pubA], [dbA, a.id, privA], [dbB, b.id, pubB]] as const) {
    await unsetSpacePublic(db, fgaClient, driver, { spaceId, tenantId, userId: 'dev-user' }).catch(() => {})
    await deleteSpace(db, fgaClient, driver, { tenantId, spaceId, userId: 'dev-user' }).catch(() => {})
  }
  await app.close()
  await a.dispose(); await b.dispose()
  await dbA.release(); await dbB.release()
  valkey.disconnect(); await admin.end(); await pool.end()
}, 180_000)

describe('GET /admin/public-spaces', () => {
  it('lists the public space of the caller\'s own workspace, and not its private one', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/public-spaces', headers: a.AUTH })
    expect(res.statusCode, res.body).toBe(200)
    const ids = (res.json() as { spaces: { id: string; name: string }[] }).spaces.map((s) => s.id)
    expect(ids).toContain(pubA)
    expect(ids).not.toContain(privA)
  }, 60_000)

  it('never lists another workspace\'s public space', async () => {
    // B's admin sees B's public space. A's admin does not.
    const fromB = await app.inject({ method: 'GET', url: '/admin/public-spaces', headers: b.AUTH })
    expect(fromB.statusCode, fromB.body).toBe(200)
    expect(fromB.body).toContain(pubB)
    expect(fromB.body).not.toContain(pubA)
    const fromA = await app.inject({ method: 'GET', url: '/admin/public-spaces', headers: a.AUTH })
    expect(fromA.body).not.toContain(pubB)
    expect(fromA.body).not.toContain(NAME_PUB_B)
  }, 60_000)

  it('answers a non-admin member with a 404 that names nothing', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/public-spaces', headers: await session(a.id, a.slug, MEMBER) })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain(pubA)
    expect(res.body).not.toContain(NAME_PUB_A)
  }, 60_000)

  it('answers the manager of a public space with the same 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/public-spaces', headers: await session(a.id, a.slug, MANAGER) })
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain(pubA)
  }, 60_000)

  it('refuses a caller with no tenant role with a 404', async () => {
    await expect(listAdminPublicSpaces(dbA, fgaClient, { tenantId: a.id, userId: `pubsp-stranger-${STAMP}` }))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('refuses an admin of one workspace on another workspace\'s list', async () => {
    // dev-user administers both tenants, so remove the admin tuple in B for this check.
    const seat = { user: 'user:dev-user', relation: 'admin', object: `tenant:${b.id}` }
    await deleteTuples(fgaClient, [seat])
    try {
      await expect(listAdminPublicSpaces(dbB, fgaClient, { tenantId: b.id, userId: 'dev-user' }))
        .rejects.toMatchObject({ statusCode: 404 })
    } finally {
      await writeTuples(fgaClient, [seat])
    }
  })

  it('reports whether the list was truncated at the cap', async () => {
    const full = await app.inject({ method: 'GET', url: '/admin/public-spaces', headers: a.AUTH })
    expect((full.json() as { truncated: boolean }).truncated, 'one public space is far under the cap').toBe(false)
    // Two public spaces in A with a cap of one.
    await setSpacePublic(dbA, fgaClient, driver, { spaceId: privA, tenantId: a.id, userId: 'dev-user' })
    try {
      const cut = await listAdminPublicSpaces(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', limit: 1 })
      expect(cut.spaces).toHaveLength(1)
      expect(cut.truncated).toBe(true)
      const exact = await listAdminPublicSpaces(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user', limit: 2 })
      expect(exact.spaces).toHaveLength(2)
      expect(exact.truncated, 'exactly at the cap is not cut').toBe(false)
    } finally {
      await unsetSpacePublic(dbA, fgaClient, driver, { spaceId: privA, tenantId: a.id, userId: 'dev-user' })
    }
  })

  it('drops a space as soon as it is taken off the web', async () => {
    await unsetSpacePublic(dbA, fgaClient, driver, { spaceId: pubA, tenantId: a.id, userId: 'dev-user' })
    try {
      const after = await listAdminPublicSpaces(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user' })
      expect(after.spaces.map((s) => s.id)).not.toContain(pubA)
    } finally {
      await setSpacePublic(dbA, fgaClient, driver, { spaceId: pubA, tenantId: a.id, userId: 'dev-user' })
    }
    const back = await listAdminPublicSpaces(dbA, fgaClient, { tenantId: a.id, userId: 'dev-user' })
    expect(back.spaces.map((s) => s.id)).toContain(pubA)
  })
})
