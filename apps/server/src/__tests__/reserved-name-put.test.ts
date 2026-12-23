// A custom role created before its name became reserved can still be edited under that name. No
// role may newly take a built-in name.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { createSession } from '../auth/session.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const ADMIN = 'dev-user'

let app: FastifyInstance
let cookie = ''
let headers: Record<string, string>
const created: string[] = []

// Create through the route, then rename the row, to get a role that predates the reservation.
async function makeRole(name: string, capabilities: string[]): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/admin/roles', headers, payload: { name: `tmp-${name}-${STAMP}`, capabilities, scope: 'resource' } })
  if (res.statusCode !== 201) throw new Error(`role create: ${res.statusCode} ${res.body.slice(0, 200)}`)
  const id: string = res.json().id
  created.push(id)
  await adminPool`UPDATE roles SET name = ${name} WHERE id = ${id}`
  return id
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  cookie = `wks_sess=${await createSession(app.valkey, { tenantId: TENANT, sub: ADMIN, role: 'admin' })}`
  headers = { host: 'dev.localhost', cookie }
}, 120_000)

afterAll(async () => {
  for (const id of created) {
    await adminPool`DELETE FROM role_assignments WHERE role_id = ${id}`.catch(() => {})
    await adminPool`DELETE FROM roles WHERE id = ${id}`.catch(() => {})
  }
  await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('roles that predate a reserved name', () => {
  it('lets an existing `commenter` role be edited under its own name', async () => {
    const id = await makeRole(`commenter`, ['view'])
    const res = await app.inject({
      method: 'PUT', url: `/admin/roles/${id}`, headers,
      payload: { name: 'commenter', capabilities: ['view', 'comment'] },
    })
    expect(res.statusCode, res.body.slice(0, 200)).toBe(200)
    const [row] = await adminPool<{ capabilities: string[] }[]>`SELECT capabilities FROM roles WHERE id = ${id}`
    expect([...row.capabilities].sort(), 'the edit was actually saved').toEqual(['comment', 'view'])
  }, 120_000)

  it('refuses to create or rename into a built-in name', async () => {
    // `editor` is a built-in name that no fixture role predates.
    const post = await app.inject({
      method: 'POST', url: '/admin/roles', headers,
      payload: { name: 'editor', capabilities: ['comment'], scope: 'resource' },
    })
    expect(post.statusCode, 'a new role cannot claim a built-in name').toBe(400)

    // Renaming into a built-in name is not covered by the exemption.
    const other = await makeRole(`renamer-${STAMP}`, ['view'])
    const put = await app.inject({
      method: 'PUT', url: `/admin/roles/${other}`, headers,
      payload: { name: 'editor', capabilities: ['view'] },
    })
    expect(put.statusCode, 'a different role cannot rename into a built-in name').toBe(400)
  }, 120_000)

  it('the exemption requires an exact name match', async () => {
    const id = await makeRole(`fussy-${STAMP}`, ['view'])
    for (const name of ['Editor', 'MANAGER', 'admin']) {
      const res = await app.inject({ method: 'PUT', url: `/admin/roles/${id}`, headers, payload: { name, capabilities: ['view'] } })
      expect(res.statusCode, `renaming to "${name}" is still refused`).toBe(400)
    }
  }, 120_000)

  it('reserves `commenter` for new roles', async () => {
    // The first test's role keeps the name, but a new role may not take it.
    const post = await app.inject({
      method: 'POST', url: '/admin/roles', headers,
      payload: { name: `commenter`, capabilities: ['comment'], scope: 'resource' },
    })
    // A regression must not leave the shared tenant holding the name.
    if (post.statusCode === 201) created.push((JSON.parse(post.body) as { id: string }).id)
    expect(post.statusCode, post.body.slice(0, 200)).toBe(400)
    expect(JSON.parse(post.body).code).toBe('role_name_reserved')
  }, 120_000)
})
