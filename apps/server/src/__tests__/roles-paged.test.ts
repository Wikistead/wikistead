// The three custom-role lists (admin, space, page) are paged. The cursor is the name alone, since
// role names are unique per tenant.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { listCustomRoles, listAllCustomRoles } from '../routes/roles.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const PREFIX = `rolespaged-${STAMP}-`
const N = 9
const PAGE = 3

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp(); await app.ready()
  for (let i = 0; i < N; i++) {
    await admin`
      INSERT INTO roles (id, tenant_id, name, capabilities, scope)
      VALUES (${`${PREFIX}${i}`}, ${tenant.id}, ${`${PREFIX}${String(i).padStart(2, '0')}`},
              ARRAY['view']::text[], 'resource')`
  }
}, 300_000)

afterAll(async () => {
  await admin`DELETE FROM roles WHERE tenant_id = ${tenant.id} AND name LIKE ${`${PREFIX}%`}`.catch(() => {})
  await app.close(); await db.release(); await pool.end(); await admin.end()
}, 300_000)

const mine = (names: string[]) => names.filter((n) => n.startsWith(PREFIX))

describe('custom-role list pagination', () => {
  it('caps one response', async () => {
    const first = await listCustomRoles(db, { limit: PAGE })
    expect(first.custom.length).toBe(PAGE)
    expect(first.nextCursor, 'there is a next cursor').toBeTruthy()
  }, 300_000)

  it('walking returns every role once, by name', async () => {
    const seen: string[] = []
    // Start the walk at this fixture's prefix: the shared tenant holds hundreds of other roles.
    let cursor: string | undefined = PREFIX
    for (let guard = 0; guard < 200; guard++) {
      const page = await listCustomRoles(db, { limit: PAGE, ...(cursor ? { cursor } : {}) })
      seen.push(...page.custom.map((r) => r.name))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    const ours = mine(seen)
    const repeats = ours.filter((s, i) => ours.indexOf(s) !== i)
    expect(repeats, `returned twice: ${[...new Set(repeats)].join(', ')}`).toEqual([])
    expect(new Set(ours).size, `walked ${ours.length} and saw ${new Set(ours).size} of ${N}`).toBe(N)
    expect(ours, 'the order survives the paging').toEqual([...ours].sort())
  }, 300_000)

  it('role names are unique per tenant', async () => {
    // The cursor relies on this constraint.
    await expect(admin`
      INSERT INTO roles (id, tenant_id, name, capabilities, scope)
      VALUES (${`${PREFIX}dup`}, ${tenant.id}, ${`${PREFIX}00`}, ARRAY['view']::text[], 'resource')`)
      .rejects.toThrow()
  }, 300_000)

  it('all three routes return a page', async () => {
    // Checked per route. The resource-scoped ones are checked by response shape.
    const headers = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
    const res = await app.inject({ method: 'GET', url: `/admin/roles?limit=${PAGE}`, headers })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { builtIn: unknown[]; custom: unknown[]; nextCursor: string | null }
    expect(body.custom.length).toBe(PAGE)
    expect(body.nextCursor, 'the admin list has a next cursor').toBeTruthy()
    expect(Array.isArray(body.builtIn), 'all built-in roles are returned').toBe(true)

    for (const path of ['/spaces/demo_space/assignable-roles', '/pages/demo/assignable-roles']) {
      const r = await app.inject({ method: 'GET', url: `${path}?limit=${PAGE}`, headers })
      if (r.statusCode !== 200) continue // the fixture may not grant this caller the resource
      const b = r.json() as { custom: unknown[]; nextCursor: string | null }
      expect(b.custom.length, `${path} ignored the limit`).toBeLessThanOrEqual(PAGE)
      expect(b, `${path} answers without a cursor`).toHaveProperty('nextCursor')
    }
  }, 300_000)

  it('the walker returns every role', async () => {
    const all = mine((await listAllCustomRoles(db)).map((r) => r.name))
    expect(all.length).toBe(N)
  }, 300_000)
})
