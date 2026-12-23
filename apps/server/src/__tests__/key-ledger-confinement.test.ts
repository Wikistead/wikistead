// The API key list reports each key's space and capability confinement. The count is the full list, but
// space names are resolved only for spaces the current user can view.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes, createHash } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { listApiKeys } from '../routes/api-keys.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const OUTSIDER = `keyledger-outsider-${STAMP}`
const SEEN = `keyledger-seen-${STAMP}`
const UNSEEN = `keyledger-unseen-${STAMP}`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let db: TenantDb

const tuples = [
  { user: `tenant:${T}`, relation: 'tenant', object: `space:${SEEN}` },
  { user: `tenant:${T}`, relation: 'tenant', object: `space:${UNSEEN}` },
  // OUTSIDER can view only one of the key's two spaces
  { user: `user:${OUTSIDER}`, relation: 'viewer', object: `space:${SEEN}` },
  { user: `user:${OWNER}`, relation: 'viewer', object: `space:${SEEN}` },
  { user: `user:${OWNER}`, relation: 'viewer', object: `space:${UNSEEN}` },
]

async function mintKey(name: string, opts: { spaces?: string[]; capabilities?: string[] }): Promise<void> {
  const prefix = randomBytes(6).toString('base64url')
  await admin`
    INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope, capabilities, space_ids)
    VALUES (${T}, ${OWNER}, ${`keyledger-${name}-${STAMP}`}, ${`wks_${prefix}`},
            ${createHash('sha256').update(randomBytes(8)).digest('hex')}, 'write',
            ${opts.capabilities ?? null}, ${opts.spaces ?? null})`
}

const keyNamed = (list: Awaited<ReturnType<typeof listApiKeys>>, suffix: string) =>
  list.find((k) => k.name === `keyledger-${suffix}-${STAMP}`)!

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(T))
  await seatMembers(admin, T, [OUTSIDER])
  await ensureMembers(T, [OUTSIDER])
  for (const id of [SEEN, UNSEEN]) {
    await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${id}, ${T}, ${id}) ON CONFLICT (id) DO NOTHING`
  }
  await writeTuples(fgaClient, tuples).catch(() => {})
  await mintKey('confined', { spaces: [SEEN, UNSEEN], capabilities: ['view'] })
  await mintKey('plain', {})
}, 180_000)

afterAll(async () => {
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${`keyledger-%-${STAMP}`}`.catch(() => {})
  await deleteTuples(fgaClient, [...tuples, ...memberTuples(T, [OUTSIDER])]).catch(() => {})
  await admin`DELETE FROM spaces WHERE id IN (${SEEN}, ${UNSEEN})`.catch(() => {})
  await unseatMembers(admin, T, [OUTSIDER]).catch(() => {})
  await db.release(); await admin.end(); await pool.end()
}, 180_000)

describe('the key list reports confinement', () => {
  it('carries spaces and verbs on a confined key and neither on an unconfined one', async () => {
    const list = await listApiKeys(db, fgaClient, OWNER)
    const confined = keyNamed(list, 'confined')
    expect(confined.spaces?.count, 'both spaces counted').toBe(2)
    expect(confined.capabilities, 'capabilities returned').toEqual(['view'])

    const plain = keyNamed(list, 'plain')
    expect(plain.spaces, 'unconfined key has no spaces').toBeUndefined()
    expect(plain.capabilities).toBeUndefined()
  }, 180_000)
})

describe('space names are resolved for the current user', () => {
  it('a user who can see one of two spaces gets one name and a count of two', async () => {
    const asOutsider = await listApiKeys(db, fgaClient, OUTSIDER)
    const k = keyNamed(asOutsider, 'confined')
    expect(k.spaces?.count, 'count covers all spaces').toBe(2)
    expect(k.spaces?.named.map((s) => s.id), 'only viewable spaces named').toEqual([SEEN])
  }, 180_000)

  it('a user who can see both gets both names', async () => {
    const asOwner = await listApiKeys(db, fgaClient, OWNER)
    const k = keyNamed(asOwner, 'confined')
    expect(k.spaces?.named.map((s) => s.id).sort(), 'both named').toEqual([SEEN, UNSEEN].sort())
  }, 180_000)
})
