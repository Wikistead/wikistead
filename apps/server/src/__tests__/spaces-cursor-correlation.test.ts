// Someone who knows a candidate id could compare md5(id) with the cursor to confirm a space exists, so
// the id is AES-256-GCM encrypted instead of being hashed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash } from 'node:crypto'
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
const rawInvisibleIds: string[] = []

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(T))
}, 180_000)

afterAll(async () => {
  if (rawInvisibleIds.length) await admin`DELETE FROM spaces WHERE id = ANY(${rawInvisibleIds})`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('cursor does not reveal a known invisible id', () => {
  it('does not contain md5 of an invisible row\'s id', async () => {
    const at = new Date()
    const invisibleId = `cursorcorr-known-${STAMP}`
    // A second matching row so a `limit: 1` page reports `hasMore`.
    const invisibleId2 = `cursorcorr-known-${STAMP}-b`
    await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${invisibleId}, ${T}, ${invisibleId}, ${at})`
    await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${invisibleId2}, ${T}, ${invisibleId2}, ${new Date(at.getTime() + 1)})`
    rawInvisibleIds.push(invisibleId, invisibleId2)

    // A candidate id the attacker already knows.
    const candidateHash = createHash('md5').update(invisibleId).digest('hex')

    const before = ((at.getTime() - 1) / 1000).toFixed(6)
    const page = await listSpaces(db, app.fga, OWNER, T, { limit: 1, cursor: `${before}|${encryptCursorId('', T)}`, q: `cursorcorr-known-${STAMP}` })
    expect(page.spaces, 'should be invisible to dev-user').toEqual([])
    expect(page.nextCursor, 'cursor expected').not.toBeNull()

    // Check only the id field (index 1) because other fields echo the caller's `q`, which equals the id here.
    const idToken = page.nextCursor!.split('|')[1]!
    expect(idToken).not.toBe(candidateHash)
    expect(idToken).not.toContain(candidateHash)
    expect(idToken).not.toContain(invisibleId)
  }, 180_000)

  it('gives different cursor tokens for the same row on two walks', async () => {
    const at = new Date()
    const invisibleId = `cursorcorr-corr-${STAMP}`
    // A second matching row so a `limit: 1` page reports `hasMore`.
    const invisibleId2 = `cursorcorr-corr-${STAMP}-b`
    await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${invisibleId}, ${T}, ${invisibleId}, ${at})`
    await admin`INSERT INTO spaces (id, tenant_id, name, created_at) VALUES (${invisibleId2}, ${T}, ${invisibleId2}, ${new Date(at.getTime() + 1)})`
    rawInvisibleIds.push(invisibleId, invisibleId2)

    const before = ((at.getTime() - 1) / 1000).toFixed(6)
    const opts = { limit: 1, cursor: `${before}|${encryptCursorId('', T)}`, q: `cursorcorr-corr-${STAMP}` }
    const first = await listSpaces(db, app.fga, OWNER, T, opts)
    const second = await listSpaces(db, app.fga, OWNER, T, opts)
    expect(first.nextCursor).not.toBeNull()
    expect(second.nextCursor).not.toBeNull()
    // md5 would give the same value both times. AES-GCM uses a random IV.
    expect(first.nextCursor).not.toBe(second.nextCursor)
  }, 180_000)
})

// A real cursor resumes without restarting, and a tampered one restarts instead of erroring.
describe('cursor resume and restart', () => {
  const made: string[] = []
  afterAll(async () => {
    for (const id of made) await deleteSpace(db, app.fga, app.searchDriver, { tenantId: T, spaceId: id, userId: OWNER }).catch(() => {})
  }, 60_000)

  it('resumes with a cursor minted by listSpaces', async () => {
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const sp = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `cursorcorr-resume-${STAMP}-${i}` })
      made.push(sp.id); ids.push(sp.id)
    }
    const first = await listSpaces(db, app.fga, OWNER, T, { limit: 1, q: `cursorcorr-resume-${STAMP}`, order: 'name' })
    expect(first.restarted, 'first page should not be a restart').toBeUndefined()
    expect(first.nextCursor).not.toBeNull()
    const second = await listSpaces(db, app.fga, OWNER, T, { limit: 1, cursor: first.nextCursor!, q: `cursorcorr-resume-${STAMP}`, order: 'name' })
    // Resuming with a minted cursor must not restart.
    expect(second.restarted, 'should resume').toBeUndefined()
    expect(second.spaces.map((s) => s.id)).not.toEqual(first.spaces.map((s) => s.id))
  }, 180_000)

  it('restarts the walk when the id token is tampered with', async () => {
    // Two matching spaces so a `limit: 1` page reports `hasMore`.
    const sp1 = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `cursorcorr-tamper-${STAMP}-a` })
    const sp2 = await createSpace(db, app.fga, { tenantId: T, plan: 'business', userId: OWNER, name: `cursorcorr-tamper-${STAMP}-b` })
    made.push(sp1.id, sp2.id)
    const first = await listSpaces(db, app.fga, OWNER, T, { limit: 1, q: `cursorcorr-tamper-${STAMP}` })
    expect(first.nextCursor).not.toBeNull()
    const [at, idToken, ...rest] = first.nextCursor!.split('|')
    const tamperedToken = Buffer.from(idToken!, 'base64url').map((b, i) => (i === 0 ? b ^ 0xff : b))
    const tamperedCursor = [at, Buffer.from(tamperedToken).toString('base64url'), ...rest].join('|')
    const resumed = await listSpaces(db, app.fga, OWNER, T, { limit: 1, cursor: tamperedCursor, q: `cursorcorr-tamper-${STAMP}` })
    expect(resumed.restarted, 'should restart').toBe(true)
  }, 180_000)
})
