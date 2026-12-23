// `GET /spaces/:id/workspace-admins` lists workspace admins who reach a shared space through
// `admin from tenant`, which the roster (direct grants only) does not show. Covers: users, admin groups
// and admins with direct grants are listed. Personal spaces list nobody, other workspaces' admins never
// appear, and the route uses the roster's gate. Real Postgres and OpenFGA.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { groupGrantee } from '../auth/group-sync.js'
import { createSpace, deleteSpace, listAllSpaceAccess, listSpaceWorkspaceAdmins } from '../routes/spaces.js'
import { spaceGrantTuplesFor } from '../space-grant-expansion.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

const DEV = 'dev-user' // admin of both workspaces and creator of the shared space
const ADMIN2 = `wsadmins-admin2-${STAMP}` //     an admin with no grant on the shared space
const MEMBER = `wsadmins-member-${STAMP}` //     an ordinary member, no grant
const ROSTER = `wsadmins-roster-${STAMP}` //     an ordinary member holding the membership verb on the shared space
const CARRIER = `wsadmins-carrier-${STAMP}` //   a member carrying the admin group (so its name resolves)
const OUTSIDER = `wsadmins-outsider-${STAMP}` // an admin of another workspace
const GROUP = `wsadmins-ops-${STAMP}`

let app: FastifyInstance
let pt: PrivateTenant, other: PrivateTenant
let db: TenantDb, otherDb: TenantDb
let sharedId = '', personalId = '', otherSpaceId = ''
const extra: { user: string; relation: string; object: string }[] = []

const seat = async (tenantId: string, sub: string, role: 'admin' | 'member', groups: string[] = []) => {
  await admin`INSERT INTO members (tenant_id, sub, email, role, groups) VALUES (${tenantId}, ${sub}, ${`${sub}@wsadmins.test`}, ${role}, ${groups})
              ON CONFLICT (tenant_id, sub) DO UPDATE SET role = EXCLUDED.role, groups = EXCLUDED.groups`
  const t = [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }]
  if (role === 'admin') t.push({ user: `user:${sub}`, relation: 'admin', object: `tenant:${tenantId}` })
  for (const x of t) { await writeTuples(fgaClient, [x]).catch(() => {}); extra.push(x) }
}
const headersFor = async (tenant: PrivateTenant, sub: string, role: 'admin' | 'member') => {
  const sid = await createSession(valkey, { tenantId: tenant.id, sub, role })
  return { host: `${tenant.slug}.localhost`, cookie: `${SESSION_COOKIE}=${sid}` }
}
const grantees = (rows: { grantee: string }[]) => rows.map((r) => r.grantee)

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, 'twsadminsa')
  other = await privateTenant(admin, 'twsadminsb')
  db = await acquireTenantDb(asTenant(pt.id))
  otherDb = await acquireTenantDb(asTenant(other.id))
  await seat(pt.id, ADMIN2, 'admin')
  await seat(pt.id, MEMBER, 'member')
  await seat(pt.id, ROSTER, 'member')
  await seat(pt.id, CARRIER, 'member', [GROUP])
  await seat(other.id, OUTSIDER, 'admin')
  // A group may hold the tenant tier.
  const groupAdmin = { user: groupGrantee(pt.id, GROUP), relation: 'admin', object: `tenant:${pt.id}` }
  await writeTuples(fgaClient, [groupAdmin]).catch(() => {}); extra.push(groupAdmin)

  sharedId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: DEV, plan: 'business', name: `wsadmins shared ${STAMP}` })).id
  // The membership verb alone, as a custom role would grant it. The built-in route does not offer it.
  const verb = spaceGrantTuplesFor(`user:${ROSTER}`, 'manageAccess', sharedId)
  await writeTuples(fgaClient, verb); extra.push(...verb)
  // The personal space belongs to ADMIN2, an admin, so an empty list is not due to the owner's role.
  await admin`UPDATE tenants SET personal_space_pending = true WHERE id = ${pt.id}`
  personalId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: ADMIN2, plan: 'business', name: `wsadmins personal ${STAMP}`, personal: true })).id
  otherSpaceId = (await createSpace(otherDb, fgaClient, { tenantId: other.id, userId: DEV, plan: 'business', name: `wsadmins other ${STAMP}` })).id
}, 120_000)

afterAll(async () => {
  await app.close()
  for (const [d, t, id, by] of [[db, pt, sharedId, DEV], [db, pt, personalId, ADMIN2], [otherDb, other, otherSpaceId, DEV]] as const) {
    if (id) await deleteSpace(d, fgaClient, driver, { tenantId: t.id, spaceId: id, userId: by }).catch(() => {})
  }
  await deleteTuples(fgaClient, extra).catch(() => {})
  await db.release(); await otherDb.release()
  await pt.dispose(); await other.dispose()
  await valkey.quit(); await pool.end(); await admin.end()
}, 120_000)

describe('a shared space lists its workspace admins', () => {
  it('lists users, admin groups by name, and admins who also hold a grant', async () => {
    const rows = await listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: sharedId, tenantId: pt.id, userId: DEV })
    const g = grantees(rows)
    expect(g).toContain(`user:${DEV}`)
    expect(g).toContain(`user:${ADMIN2}`)
    const group = rows.find((r) => r.grantee === groupGrantee(pt.id, GROUP))
    expect(group?.groupName, 'group should be listed by name').toBe(GROUP)
    // Members without the admin tier are not listed.
    expect(g).not.toContain(`user:${MEMBER}`)
    expect(g).not.toContain(`user:${ROSTER}`)
    expect(new Set(g).size, 'a principal appears once').toBe(g.length)
    // Only the caller's own row is marked.
    expect(rows.filter((r) => r.self).map((r) => r.grantee)).toEqual([`user:${DEV}`])
  })

  it('lists an admin with a direct grant on both lists', async () => {
    // DEV holds a direct `manager` tuple and also reaches the space as an admin. The UI shows one row.
    const roster = grantees(await listAllSpaceAccess(fgaClient, db, { spaceId: sharedId, tenantId: pt.id, userId: DEV }))
    expect(roster).toContain(`user:${DEV}`)
    const admins = grantees(await listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: sharedId, tenantId: pt.id, userId: DEV }))
    expect(admins).toContain(`user:${DEV}`)
    // An admin without a grant appears only here.
    expect(roster).not.toContain(`user:${ADMIN2}`)
  })
})

describe('a personal space lists nobody', () => {
  it('returns an empty list to the owner, who is an admin', async () => {
    const rows = await listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: personalId, tenantId: pt.id, userId: ADMIN2 })
    expect(rows).toEqual([])
  })

  it('refuses another admin of the same workspace', async () => {
    await expect(listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: personalId, tenantId: pt.id, userId: DEV }))
      .rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('workspace boundary', () => {
  it("another workspace's admins never appear", async () => {
    const g = grantees(await listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: sharedId, tenantId: pt.id, userId: DEV }))
    expect(g).not.toContain(`user:${OUTSIDER}`)
    const og = grantees(await listSpaceWorkspaceAdmins(fgaClient, otherDb, { spaceId: otherSpaceId, tenantId: other.id, userId: DEV }))
    expect(og).toContain(`user:${OUTSIDER}`)
    expect(og).not.toContain(`user:${ADMIN2}`)
  })

  it("returns nothing for a space in another workspace, even when the gate passes", async () => {
    // DEV is an admin of both workspaces, so the FGA gate passes. The tenant edge keeps the lists apart.
    const rows = await listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: otherSpaceId, tenantId: pt.id, userId: DEV })
    expect(rows).toEqual([])
  })

  it('an outsider is refused', async () => {
    await expect(listSpaceWorkspaceAdmins(fgaClient, db, { spaceId: sharedId, tenantId: pt.id, userId: OUTSIDER }))
      .rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('route gate', () => {
  it('the manager reads it over HTTP', async () => {
    const res = await app.inject({ method: 'GET', url: `/spaces/${sharedId}/workspace-admins`, headers: await headersFor(pt, DEV, 'admin') })
    expect(res.statusCode).toBe(200)
    expect(grantees(res.json().admins)).toContain(`user:${ADMIN2}`)
  })

  it('lets a non-admin access manager read it', async () => {
    const h = await headersFor(pt, ROSTER, 'member')
    const roster = await app.inject({ method: 'GET', url: `/spaces/${sharedId}/access`, headers: h })
    const res = await app.inject({ method: 'GET', url: `/spaces/${sharedId}/workspace-admins`, headers: h })
    expect(roster.statusCode).toBe(200)
    expect(res.statusCode).toBe(200)
    expect(grantees(res.json().admins)).toContain(`user:${ADMIN2}`)
  })

  it('refuses a member without the membership verb, as the roster does', async () => {
    const h = await headersFor(pt, MEMBER, 'member')
    const roster = await app.inject({ method: 'GET', url: `/spaces/${sharedId}/access`, headers: h })
    const res = await app.inject({ method: 'GET', url: `/spaces/${sharedId}/workspace-admins`, headers: h })
    expect(roster.statusCode).toBeGreaterThanOrEqual(400)
    expect(res.statusCode).toBe(roster.statusCode)
    expect(res.body).not.toContain(ADMIN2)
  })

  it('answers an unknown space like the roster', async () => {
    const h = await headersFor(pt, DEV, 'admin')
    const ghost = '00000000-0000-4000-8000-000000001918'
    const roster = await app.inject({ method: 'GET', url: `/spaces/${ghost}/access`, headers: h })
    const res = await app.inject({ method: 'GET', url: `/spaces/${ghost}/workspace-admins`, headers: h })
    expect(res.statusCode).toBe(roster.statusCode)
  })
})
