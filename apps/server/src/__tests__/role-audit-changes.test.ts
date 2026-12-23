// Audit events for custom role create, edit and delete carry the role name and capabilities, and an
// edit records only what changed. No rows are written when no ledger is composed in.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { auditLedgerRegistered } from '../audit/sink.js'
import { drainLedgerFor } from './helpers/expect-ledger.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const P = `rac-${Date.now().toString(36)}`

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM roles WHERE tenant_id = ${T} AND name LIKE ${`${P}%`}`.catch(() => {})
  await app?.close()
  await pool.end()
  await admin.end()
}, 60_000)

type Changes = Record<string, { from: unknown; to: unknown }> | null
async function changesFor(action: string, roleId: string): Promise<Changes[]> {
  await drainLedgerFor(admin, T)
  return (await admin<{ changes: Changes }[]>`
    SELECT changes FROM audit_log WHERE tenant_id = ${T} AND action = ${action} AND target = ${`role:${roleId}`} ORDER BY seq`).map((r) => r.changes)
}
const expectComposed = (rows: Changes[], expected: Changes[]) =>
  expect(rows).toEqual(auditLedgerRegistered() ? expected : [])

describe('role audit events name the role', () => {
  it('records changes for create, rename, edit and delete', async () => {
    const res = await app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name: `${P}-a`, capabilities: ['view'] } })
    expect(res.statusCode).toBe(201)
    const id = res.json().id as string
    expectComposed(await changesFor('role.created', id), [
      { role_name: { from: null, to: `${P}-a` }, role_capabilities: { from: null, to: 'view' } },
    ])

    // A rename, then a capability edit, then a no-op save.
    await app.inject({ method: 'PUT', url: `/admin/roles/${id}`, headers: H, payload: { name: `${P}-b`, capabilities: ['view'] } })
    await app.inject({ method: 'PUT', url: `/admin/roles/${id}`, headers: H, payload: { name: `${P}-b`, capabilities: ['view', 'comment'] } })
    await app.inject({ method: 'PUT', url: `/admin/roles/${id}`, headers: H, payload: { name: `${P}-b`, capabilities: ['view', 'comment'] } })
    expectComposed(await changesFor('role.updated', id), [
      { role_name: { from: `${P}-a`, to: `${P}-b` } },
      { role_capabilities: { from: 'view', to: 'view,comment' } },
      null, // nothing changed
    ])

    expect((await app.inject({ method: 'DELETE', url: `/admin/roles/${id}`, headers: H })).statusCode).toBe(204)
    expectComposed(await changesFor('role.deleted', id), [
      { role_name: { from: `${P}-b`, to: null }, role_capabilities: { from: 'view,comment', to: null } },
    ])
  })
})
