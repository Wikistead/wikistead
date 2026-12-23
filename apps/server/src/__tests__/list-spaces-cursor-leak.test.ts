// The cursor is anchored on the unfiltered SQL row, so the row id is encrypted. With a hash, a guessed id
// could be confirmed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { listSpaces, createSpace, deleteSpace } from '../routes/spaces.js'
import { encryptCursorId } from '../routes/opaque-cursor-id.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const OWNER = 'dev-user'
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
const made: string[] = []
// Raw rows with no FGA tuples, so nobody can see them.
const rawInvisibleIds: string[] = []

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
  await admin`DELETE FROM spaces WHERE tenant_id = ${T} AND id LIKE 'lscur-%'`.catch(() => {})
}, 180_000)

afterAll(async () => {
  if (rawInvisibleIds.length) await admin`DELETE FROM spaces WHERE id = ANY(${rawInvisibleIds})`.catch(() => {})
  for (const id of made) await deleteSpace(db, app.fga, app.searchDriver, { tenantId: T, spaceId: id, userId: OWNER }).catch(() => {})
  await admin`DELETE FROM spaces WHERE tenant_id = ${T} AND id = ANY(${made})`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 180_000)

describe('listSpaces never puts a real space id in nextCursor', () => {
  it("never puts a visible row's id in nextCursor during a normal walk", async () => {
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const sp = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `lscur-a-${i}-${STAMP}` })
      made.push(sp.id); ids.push(sp.id)
    }
    const first = await listSpaces(db, app.fga, OWNER, T, { limit: 2, q: `lscur-a-` })
    expect(first.nextCursor, 'there is a next page').toBeTruthy()
    for (const id of ids) expect(first.nextCursor, `the cursor must not contain row id ${id}`).not.toContain(id)
  }, 180_000)

  it('an invisible row between visible ones does not leak its id in nextCursor', async () => {
    const visA = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `lscur-b-0-${STAMP}` })
    made.push(visA.id)
    // A row with no FGA tuples, created between the two visible spaces.
    const mid = new Date()
    const invisibleId = `lscur-b-mid-${STAMP}`
    await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${invisibleId}, ${T}, ${invisibleId}, ${mid})`
    rawInvisibleIds.push(invisibleId)
    const visB = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `lscur-b-2-${STAMP}` })
    made.push(visB.id)

    const page = await listSpaces(db, app.fga, OWNER, T, { limit: 2, q: `lscur-b-` })
    expect(page.spaces.map((s) => s.id), 'the invisible row is correctly excluded from spaces').toEqual([visA.id])
    expect(page.nextCursor, 'the walk must still be resumable').toBeTruthy()
    expect(page.nextCursor, "the invisible row's own id must not appear in the cursor").not.toContain(invisibleId)
  }, 180_000)

  it('an all-invisible window still returns a resumable cursor', async () => {
    const at = new Date()
    const ids = [`lscur-c-0-${STAMP}`, `lscur-c-1-${STAMP}`, `lscur-c-2-${STAMP}`]
    for (let i = 0; i < ids.length; i++) {
      await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${ids[i]}, ${T}, ${ids[i]}, ${new Date(at.getTime() + i)})`
      rawInvisibleIds.push(ids[i]!)
    }
    const before = ((at.getTime() - 1) / 1000).toFixed(6)
    const page = await listSpaces(db, app.fga, OWNER, T, { limit: 2, cursor: `${before}|${encryptCursorId('', T)}` })
    expect(page.spaces, 'the caller may see none of this raw-row window').toEqual([])
    expect(page.nextCursor, 'an empty page still has a resume cursor').not.toBeNull()
    for (const id of ids) expect(page.nextCursor).not.toContain(id)
  }, 180_000)
})

// Anchoring the cursor on visible rows only would report no next page and strand the walk.
describe('the unfiltered-cursor rule holds at limit 1', () => {
  it('an all-invisible window at limit 1 still reports a next page', async () => {
    // Two rows, so a `limit: 1` page still sees a "+1" row and reports `hasMore`.
    const at = new Date()
    const ids = [`lscur-d-0-${STAMP}`, `lscur-d-1-${STAMP}`]
    for (let i = 0; i < ids.length; i++) {
      await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${ids[i]}, ${T}, ${ids[i]}, ${new Date(at.getTime() + i)})`
      rawInvisibleIds.push(ids[i]!)
    }
    const before = ((at.getTime() - 1) / 1000).toFixed(6)
    const page = await listSpaces(db, app.fga, OWNER, T, { limit: 1, cursor: `${before}|${encryptCursorId('', T)}` })
    // The anchor comes from the SQL row, so more is reported although nothing is visible.
    expect(page.nextCursor, 'the walk can resume').not.toBeNull()
  }, 180_000)
})
