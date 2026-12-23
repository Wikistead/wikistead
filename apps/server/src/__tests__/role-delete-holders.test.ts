// Deleting a custom role that is assigned: refused with 409 and a count unless the request says
// `holders=remove` or `moveTo=<roleId>`. Moving holders is subject to the assignment ceiling.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { assignRoleInTx } from '../routes/roles.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user' // tenant admin + the space's manager (creator)
const STAMP = Date.now().toString(36)
const P = `rdh-${STAMP}`
const ATTACKER = `${P}-rolemgr` // holds only manage_roles (tenant scope)
const A = `${P}-a`
const B = `${P}-b`
const C = `${P}-c`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const OWNER_H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance
let db: TenantDb
let spaceId: string
let attackerCookie = ''
const cleanup: { user: string; relation: string; object: string }[] = []

async function role(name: string, capabilities: string[], scope: 'resource' | 'tenant' = 'resource'): Promise<string> {
  const id = randomUUID()
  await db.sql`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${id}, ${T}, ${`${P}-${name}`}, ${capabilities}, ${scope})`
  return id
}
const assign = (roleId: string, capabilities: string[], sub: string) => assignRoleInTx(db, fgaClient, app.searchDriver, {
  tenant: { id: T, plan: 'business' }, roleId, capabilities: capabilities as never,
  resourceType: 'space', resourceId: spaceId, principal: `user:${sub}`, actorSub: OWNER,
})
const holds = (sub: string, capability: string) => check(fgaClient, `user:${sub}`, capability as never, { type: 'space', id: spaceId })
const assignmentsOf = async (roleId: string) =>
  (await admin<{ principal: string }[]>`SELECT principal FROM role_assignments WHERE role_id = ${roleId} ORDER BY principal`).map((r) => r.principal)
const roleExists = async (roleId: string) => (await admin`SELECT 1 FROM roles WHERE id = ${roleId}`).length === 1
const del = (roleId: string, query: string, headers: Record<string, string> = OWNER_H) =>
  app.inject({ method: 'DELETE', url: `/admin/roles/${roleId}${query}`, headers })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
  spaceId = (await createSpace(db, fgaClient, { tenantId: T, userId: OWNER, plan: 'business', name: P })).id
  for (const sub of [ATTACKER, A, B, C]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${`${sub}@fixture.test`}, 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
  const tuples = [
    ...[ATTACKER, A, B, C].map((sub) => ({ user: `user:${sub}`, relation: 'member', object: `tenant:${T}` })),
    { user: `user:${ATTACKER}`, relation: 'manage_roles', object: `tenant:${T}` },
  ]
  await writeTuples(fgaClient, tuples)
  cleanup.push(...tuples)
  attackerCookie = `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId: T, sub: ATTACKER })}`
}, 180_000)

afterAll(async () => {
  await deleteTuples(fgaClient, cleanup).catch(() => {})
  await admin`DELETE FROM role_assignments WHERE resource_type = 'space' AND resource_id = ${spaceId}`.catch(() => {})
  await admin`DELETE FROM roles WHERE tenant_id = ${T} AND name LIKE ${`${P}-%`}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub LIKE ${`${P}-%`}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: T, spaceId, userId: OWNER }).catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('deleting a role that people hold', () => {
  it('the role list reports assignment counts', async () => {
    const held = await role('counted', ['view'])
    const idle = await role('counted-idle', ['view'])
    await assign(held, ['view'], A)
    const res = await app.inject({ method: 'GET', url: `/admin/roles?cursor=${encodeURIComponent(`${P}-count`)}&limit=5`, headers: OWNER_H })
    const custom = (res.json() as { custom: { id: string; holderCount?: number }[] }).custom
    expect(custom.find((r) => r.id === held)?.holderCount).toBe(1)
    expect(custom.find((r) => r.id === idle)?.holderCount).toBe(0)
    await del(held, '?holders=remove')
    await del(idle, '')
  })

  it('returns 409 with the count when no holder option is given', async () => {
    const r = await role('undecided', ['view'])
    await assign(r, ['view'], A)
    const res = await del(r, '')
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ code: 'role_has_holders', holderCount: 1 })
    expect(await roleExists(r)).toBe(true)
    expect(await holds(A, 'view')).toBe(true)
    await del(r, '?holders=remove')
  })

  it('moveTo re-assigns every holder and deletes the role', async () => {
    const from = await role('move-from', ['view'])
    const to = await role('move-to', ['view', 'comment'])
    await assign(from, ['view'], A)
    await assign(from, ['view'], B)
    expect(await holds(A, 'comment')).toBe(false)

    const res = await del(from, `?moveTo=${to}`)
    expect(res.statusCode, res.body).toBe(204)
    expect(await roleExists(from)).toBe(false)
    expect(await assignmentsOf(to)).toEqual([`user:${A}`, `user:${B}`])
    for (const sub of [A, B]) {
      expect(await holds(sub, 'view'), `${sub} kept view`).toBe(true)
      expect(await holds(sub, 'comment'), `${sub} gained the target's comment`).toBe(true)
    }
    await del(to, '?holders=remove')
  })

  it('holders=remove revokes every holder and deletes the role', async () => {
    const r = await role('remove', ['view', 'comment'])
    await assign(r, ['view', 'comment'], C)
    expect(await holds(C, 'comment')).toBe(true)
    const res = await del(r, '?holders=remove')
    expect(res.statusCode, res.body).toBe(204)
    expect(await roleExists(r)).toBe(false)
    expect(await holds(C, 'comment')).toBe(false)
    expect(await holds(C, 'view')).toBe(false)
  })

  it('a role manager cannot move holders into a role they cannot assign', async () => {
    const from = await role('esc-from', ['view'])
    const to = await role('esc-to', ['view', 'delete']) // delete is admin-class, so assigning it needs space manage
    await assign(from, ['view'], A)
    const res = await del(from, `?moveTo=${to}`, { host: 'dev.localhost', cookie: attackerCookie })
    expect(res.statusCode).toBe(403)
    // Nothing moved.
    expect(await roleExists(from)).toBe(true)
    expect(await assignmentsOf(from)).toEqual([`user:${A}`])
    expect(await assignmentsOf(to)).toEqual([])
    expect(await holds(A, 'delete')).toBe(false)
    // The owner can make the same move.
    expect((await del(from, `?moveTo=${to}`)).statusCode).toBe(204)
    expect(await holds(A, 'delete')).toBe(true)
    await del(to, '?holders=remove')
  })

  it('refuses invalid targets and unknown options', async () => {
    const r = await role('bad-target', ['view'])
    const tenantRole = await role('bad-target-tenant', ['createSpaces'], 'tenant')
    await assign(r, ['view'], B)
    expect((await del(r, `?moveTo=${tenantRole}`)).statusCode).toBe(400)
    expect((await del(r, `?moveTo=${r}`)).statusCode).toBe(400)
    expect((await del(r, `?moveTo=${randomUUID()}`)).statusCode).toBe(404)
    expect((await del(r, '?holders=keep')).statusCode).toBe(400)
    expect((await del(r, `?holders=remove&moveTo=${tenantRole}`)).statusCode).toBe(400)
    expect(await assignmentsOf(r)).toEqual([`user:${B}`])
    await del(r, '?holders=remove')
    await del(tenantRole, '')
  })
})
