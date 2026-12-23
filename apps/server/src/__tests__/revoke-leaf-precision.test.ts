// `view` has two leaves and FGA writes are atomic, so ignoring a failed batch could report success while
// access remains.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { onDomainEvent } from '@wikistead/events'
import { createSpace, deleteSpace, revokeSpaceAccess } from '../routes/spaces.js'
import { SPACE_GRANT_RELATIONS } from '../space-grant-expansion.js'
import { buildApp } from '../app.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const OWNER = 'dev-user'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

// Capabilities granted by more than one tuple.
const MULTI_LEAF = Object.entries(SPACE_GRANT_RELATIONS).filter(([, leaves]) => leaves.length > 1)

let app: FastifyInstance
let db: TenantDb
let spaceId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: OWNER, plan: 'business', name: `leafrevoke-${STAMP}` })).id
}, 180_000)

afterAll(async () => {
  await adminPool`DELETE FROM role_assignments WHERE resource_id = ${spaceId}`.catch(() => {})
  await deleteSpace(db, fgaClient, app.searchDriver, { tenantId: TENANT, spaceId, userId: OWNER }).catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

// What the store holds for this principal on this space.
const heldFor = async (grantee: string): Promise<Set<string>> => {
  const { tuples } = await fgaClient.read({ user: grantee, object: `space:${spaceId}` })
  return new Set((tuples ?? []).map((t) => t.key?.relation ?? ''))
}

const revoke = (grantee: string, capability: string) =>
  revokeSpaceAccess(db, fgaClient, app.searchDriver, {
    spaceId, tenantId: TENANT, userId: OWNER, grantee, capability, plan: 'business',
  })


async function firedRevokes(fn: () => Promise<unknown>): Promise<number> {
  let seen = 0
  const off = onDomainEvent((e) => { if (e.type === 'space.access_revoked') seen++ })
  try { await fn() } finally { off() }
  return seen
}

describe('revoking a grant with no assignment row', () => {
  it('there is a multi-leaf capability', () => {
    expect(MULTI_LEAF.map(([cap]) => cap), 'discovered from SPACE_GRANT_RELATIONS').not.toEqual([])
  })

  for (const [capability, leaves] of MULTI_LEAF) {
    it(`removes ${capability} with only one of its ${leaves.length} leaves present`, async () => {
      const grantee = `user:leafrevoke-${capability}-${STAMP}`
      await ensureMembers(TENANT, [grantee.slice('user:'.length)])
      // A legacy grant written straight to the store: no assignment row, first leaf only.
      await writeTuples(fgaClient, [{ user: grantee, relation: leaves[0]!, object: `space:${spaceId}` }])
      expect(await heldFor(grantee), 'starting state').toEqual(new Set([leaves[0]]))

      await revoke(grantee, capability)

      // Check that the access is gone, not only the status.
      const after = await heldFor(grantee)
      for (const leaf of leaves) {
        expect(after.has(leaf), `${leaf} still grants ${capability} after a successful revoke`).toBe(false)
      }
      await deleteTuples(fgaClient, memberTuples(TENANT, [grantee.slice('user:'.length)])).catch(() => {})
    }, 120_000)
  }

  it('succeeds without an event when there is nothing to remove', async () => {
    const grantee = `user:leafrevoke-noop-${STAMP}`
    await ensureMembers(TENANT, [grantee.slice('user:'.length)])
    expect(await heldFor(grantee), 'nothing granted to begin with').toEqual(new Set())

    const fired = await firedRevokes(() => revoke(grantee, 'view'))

    // The desired state already holds.
    expect(fired, 'no webhook for a removal that removed nothing').toBe(0)
    await deleteTuples(fgaClient, memberTuples(TENANT, [grantee.slice('user:'.length)])).catch(() => {})
  }, 120_000)

  it('surfaces a delete that the store refuses', async () => {
    // A refused write must not be turned into success.
    const grantee = `user:leafrevoke-refuse-${STAMP}`
    await ensureMembers(TENANT, [grantee.slice('user:'.length)])
    await writeTuples(fgaClient, SPACE_GRANT_RELATIONS.view.map((relation) => ({ user: grantee, relation, object: `space:${spaceId}` })))
    const refusing = Object.assign(Object.create(Object.getPrototypeOf(fgaClient) as object), fgaClient, {
      write: async () => { throw new Error('the permission store is unavailable') },
    }) as typeof fgaClient

    await expect(revokeSpaceAccess(db, refusing, app.searchDriver, {
      spaceId, tenantId: TENANT, userId: OWNER, grantee, capability: 'view', plan: 'business',
    }), 'a refused delete must not be reported as a revoke').rejects.toThrow()
    expect(await heldFor(grantee), 'the access is still there').toEqual(new Set(SPACE_GRANT_RELATIONS.view))

    await deleteTuples(fgaClient, SPACE_GRANT_RELATIONS.view.map((relation) => ({ user: grantee, relation, object: `space:${spaceId}` }))).catch(() => {})
    await deleteTuples(fgaClient, memberTuples(TENANT, [grantee.slice('user:'.length)])).catch(() => {})
  }, 120_000)

  it('a real removal emits its event', async () => {
    const grantee = `user:leafrevoke-real-${STAMP}`
    await ensureMembers(TENANT, [grantee.slice('user:'.length)])
    await writeTuples(fgaClient, SPACE_GRANT_RELATIONS.view.map((relation) => ({ user: grantee, relation, object: `space:${spaceId}` })))

    const fired = await firedRevokes(() => revoke(grantee, 'view'))

    expect(fired, 'the event fires').toBe(1)
    expect(await heldFor(grantee)).toEqual(new Set())
    await deleteTuples(fgaClient, memberTuples(TENANT, [grantee.slice('user:'.length)])).catch(() => {})
  }, 120_000)
})
