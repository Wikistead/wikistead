// The filter is applied before authorization and never widens results.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { listSpaces, createSpace, deleteSpace } from '../routes/spaces.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
const made: string[] = []
const mk = async (name: string) => {
  const s = await createSpace(db, app.fga, { tenantId: T, userId: OWNER, plan: 'business', name })
  made.push(s.id)
  return s
}

// A member who can see none of this file's spaces.
const NOBODY = `spfilter-nobody-${STAMP}`

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${NOBODY}, ${`${NOBODY}@e2e.test`}, 'member')
              ON CONFLICT (tenant_id, sub) DO NOTHING`
  await writeTuples(fgaClient, [{ user: `user:${NOBODY}`, relation: 'member', object: `tenant:${T}` }]).catch(() => {})
}, 180_000)

afterAll(async () => {
  for (const id of made) await deleteSpace(db, app.fga, app.searchDriver, { tenantId: T, spaceId: id, userId: OWNER }).catch(() => {})
  await deleteTuples(fgaClient, [{ user: `user:${NOBODY}`, relation: 'member', object: `tenant:${T}` }]).catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${NOBODY}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('space name filter', () => {
  it('matches spaces beyond the first unfiltered page', async () => {
    // Create filler spaces older than the matches (`listSpaces` orders by `created_at, id`) so page one
    // is full regardless of what the tenant already holds.
    for (let i = 0; i < 5; i++) await mk(`spfilter filler ${i} ${STAMP}`)
    // Two matches with a shared marker, far enough apart that a page-one filter would miss one.
    await mk(`spfilter alpha needle ${STAMP}`)
    await mk(`spfilter beta needle ${STAMP}`)
    const hit = await listSpaces(db, app.fga, OWNER, T, { q: `needle ${STAMP}` })
    expect(hit.spaces.map((s) => s.name).sort()).toEqual([
      `spfilter alpha needle ${STAMP}`,
      `spfilter beta needle ${STAMP}`,
    ])
    // Check the unfiltered first page does not already contain both.
    const firstPage = await listSpaces(db, app.fga, OWNER, T, { limit: 5 })
    const onFirst = firstPage.spaces.filter((s) => s.name.includes(`needle ${STAMP}`)).length
    expect(onFirst, 'page one should not contain both').toBeLessThan(2)
  }, 180_000)

  it('does not return a matching space the caller cannot view', async () => {
    await mk(`spfilter secret needle ${STAMP}`)
    const asNobody = await listSpaces(db, app.fga, NOBODY, T, { q: `needle ${STAMP}` })
    expect(asNobody.spaces, 'should be hidden').toEqual([])
    expect(asNobody.nextCursor, 'no cursor expected').toBeNull()
  }, 180_000)

  it('restarts when a cursor is used with a different q', async () => {
    for (let i = 0; i < 3; i++) await mk(`spfilter bind ${i} ${STAMP}`)
    const p1 = await listSpaces(db, app.fga, OWNER, T, { q: `bind`, limit: 1 })
    expect(p1.nextCursor, 'filtered walk should have a second page').not.toBeNull()
    // same q: resumes without restarting
    const p2 = await listSpaces(db, app.fga, OWNER, T, { q: `bind`, limit: 1, cursor: p1.nextCursor! })
    expect(p2.restarted).toBeUndefined()
    // different q: restarts from the top of the new walk
    const crossed = await listSpaces(db, app.fga, OWNER, T, { q: `needle ${STAMP}`, limit: 50, cursor: p1.nextCursor! })
    expect(crossed.restarted, 'should restart').toBe(true)
    // and returns the full first page for the new q
    expect(crossed.spaces.some((s) => s.name.includes(`needle ${STAMP}`))).toBe(true)
    // dropping q also restarts a cursor minted with one
    const dropped = await listSpaces(db, app.fga, OWNER, T, { limit: 1, cursor: p1.nextCursor! })
    expect(dropped.restarted).toBe(true)
  }, 180_000)
})
