import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { ADMIN_SURFACES, readableAdminSurfaces } from '../routes/admin-surfaces.js'
import { TENANT_CAP_RELATION } from '../routes/roles.js'
import { auditLedgerRegistered } from '../audit/sink.js'
import { analyticsRegistered } from '../analytics/sink.js'
import { scimRegistered } from '../scim-sink.js'
import { billingRegistered } from '../billing-sink.js'

// `audit`, `analytics` and `scim` are listed only while their sink is registered, and exactly one of
// `usage` and `billing` is open, depending on whether billing is registered.
const composedSurface = (s: string) =>
  (s !== 'audit' || auditLedgerRegistered()) && (s !== 'analytics' || analyticsRegistered()) &&
  (s !== 'scim' || scimRegistered()) &&
  (s !== 'usage' || !billingRegistered()) && (s !== 'billing' || billingRegistered())

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const PLAIN = `admsurf-plain-${STAMP}`
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
// A real member session. The dev token signs in as `dev-user`, who is an admin.
const session = async (sub: string) => ({
  host: 'dev.localhost',
  cookie: `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: TENANT, sub, role: 'member' })}`,
})

// Every delegated capability whose relation opens a surface.
const SURFACE_RELATIONS = new Set(Object.values(ADMIN_SURFACES))
const CARVE_OUTS = (Object.entries(TENANT_CAP_RELATION) as [string, string][])
  .filter(([, relation]) => relation !== 'admin' && SURFACE_RELATIONS.has(relation))

let app: FastifyInstance
const holders = new Map<string, string>() // capability → member sub
const roleIds: string[] = []

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  for (const [cap] of CARVE_OUTS) {
    const sub = `admsurf-${cap.toLowerCase()}-${STAMP}`
    const res = await app.inject({
      method: 'POST', url: '/admin/roles', headers: H,
      payload: { name: `admsurf-${cap}-${STAMP}`, capabilities: [cap], scope: 'tenant' },
    })
    expect(res.statusCode, res.body).toBe(201)
    const roleId = (res.json() as { id: string }).id
    roleIds.push(roleId)
    // the assignment route requires a member row
    await seatMembers(admin, TENANT, [sub])
    const assign = await app.inject({
      method: 'POST', url: `/admin/roles/${roleId}/assignments`, headers: H,
      payload: { resourceType: 'tenant', resourceId: TENANT, principal: `user:${sub}` },
    })
    expect(assign.statusCode, assign.body).toBe(201)
    holders.set(cap, sub)
  }
  // A role assignment does not confer membership, which request principals need.
  await ensureMembers(TENANT, [...holders.values(), PLAIN])
}, 180_000)

afterAll(async () => {
  const { deleteTuples } = await import('@wikistead/authz')
  await deleteTuples(fgaClient, memberTuples(TENANT, [...holders.values(), PLAIN])).catch(() => {})
  for (const sub of holders.values()) await admin`DELETE FROM role_assignments WHERE principal = ${`user:${sub}`}`.catch(() => {})
  for (const id of roleIds) await admin`DELETE FROM roles WHERE id = ${id}`.catch(() => {})
  // Leftover seats would push `tenant_dev` past its seat cap and break other suites.
  await unseatMembers(admin, TENANT, [...holders.values(), PLAIN])
  await app.close(); await admin.end(); await valkey.quit(); await pool.end()
}, 120_000)

describe('admin surfaces open to the caller', () => {
  it('only names relations that a tenant role can grant', () => {
    const grantable = new Set<string>([...Object.values(TENANT_CAP_RELATION), 'admin'])
    for (const [surface, relation] of Object.entries(ADMIN_SURFACES)) {
      expect(grantable.has(relation), `${surface} is gated by ${relation}, which nothing confers`).toBe(true)
    }
    expect(CARVE_OUTS.length, 'at least one capability opens a surface').toBeGreaterThan(0)
  })

  it.each(CARVE_OUTS)('%s opens exactly the surfaces its relation gates', async (cap, relation) => {
    const sub = holders.get(cap)!
    const open = await readableAdminSurfaces(fgaClient, sub, TENANT)
    // an unregistered surface is hidden from everyone
    const expected = Object.entries(ADMIN_SURFACES)
      .filter(([s, r]) => r === relation && composedSurface(s)).map(([s]) => s)
    expect(open.sort(), `${cap} should open ${expected.join(', ')}`).toEqual(expected.sort())
    // one capability does not grant the admin-only surfaces
    const tierOnly = Object.entries(ADMIN_SURFACES).filter(([, r]) => r === 'admin').map(([s]) => s)
    for (const surface of tierOnly) expect(open, `${cap} must not open ${surface}`).not.toContain(surface)
  }, 120_000)

  it('offers a plain member no surfaces', async () => {
    expect(await readableAdminSurfaces(fgaClient, PLAIN, TENANT)).toEqual([])
  }, 120_000)

  it('offers an admin every registered surface', async () => {
    const open = await readableAdminSurfaces(fgaClient, 'dev-user', TENANT)
    expect(open.sort()).toEqual(Object.keys(ADMIN_SURFACES).filter(composedSurface).sort())
    expect(open.includes('audit'), 'audit matches auditLedgerRegistered()').toBe(auditLedgerRegistered())
    expect(open.includes('analytics'), 'analytics matches analyticsRegistered()').toBe(analyticsRegistered())
  }, 120_000)

  it('returns the caller\'s own list without requiring admin', async () => {
    const [cap] = CARVE_OUTS[0]!
    const sub = holders.get(cap)!
    const res = await app.inject({ method: 'GET', url: '/admin/surfaces', headers: await session(sub) })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { surfaces: string[] }).surfaces).toEqual(await readableAdminSurfaces(fgaClient, sub, TENANT))
  }, 120_000)
})

describe('sign-in settings for a connection manager', () => {
  it('lets the holder read the settings but not change the login policy', async () => {
    const sub = holders.get('manageConnections')!
    const res = await app.inject({ method: 'GET', url: '/admin/login-methods', headers: await session(sub) })
    expect(res.statusCode, res.body).toBe(200)
    const view = res.json() as { canManageStance: boolean; methods: Record<string, unknown> }
    expect(view.methods, 'methods are returned').toBeTruthy()
    // the login policy stays admin-only
    expect(view.canManageStance).toBe(false)
  }, 120_000)

  it('tells an admin they can change the login policy', async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/login-methods', headers: H })
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as { canManageStance: boolean }).canManageStance).toBe(true)
  }, 120_000)

  it('refuses a login policy change from the holder', async () => {
    const sub = holders.get('manageConnections')!
    const res = await app.inject({
      method: 'PATCH', url: '/admin/login-methods',
      headers: { ...(await session(sub)), 'content-type': 'application/json' },
      payload: { platformLoginEnabled: false },
    })
    expect(res.statusCode).toBe(403)
  }, 120_000)

  it('refuses the holder other admin routes', async () => {
    const sub = holders.get('manageConnections')!
    const h = await session(sub)
    expect((await app.inject({ method: 'GET', url: '/admin/roles', headers: h })).statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/members', headers: h })).statusCode).toBe(403)
  }, 120_000)
})
