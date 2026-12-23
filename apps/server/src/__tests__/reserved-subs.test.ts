import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { externalSubViolation } from './helpers/reserved-subs-helper.js'
import { mintConnectedMcpToken } from './helpers/mcp-connection.js'
import { establishMemberSession } from '../auth/session.js'
import { acceptInvite, createInvite } from '../auth/invites.js'
import { provisionTenant } from '../auth/provisioning.js'
import { buildApp } from '../app.js'
import IORedis from 'ioredis'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)

// Includes the erasure tombstone prefix `wdel_`.
const TOMBSTONE = `wdel_${randomUUID()}`
const RESERVED = [`wc00000000_intruder-${STAMP}`, `wlocal_${STAMP}`, TOMBSTONE]
const TOO_LONG = 'x'.repeat(502)

let app: FastifyInstance
let db: TenantDb
let valkey: IORedis

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  valkey = new IORedis(TEST_VALKEY_URL)
}, 60_000)

afterAll(async () => {
  await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email LIKE ${'rsubs%'}`.catch(() => {})
  await db.release(); await valkey.quit(); await app.close(); await adminPool.end(); await pool.end()
}, 60_000)

describe('reserved subs', () => {
  it('validator rejects reserved, overlong and malformed subs', () => {
    for (const s of [...RESERVED, 'wlocal_', 'wdel_']) expect(externalSubViolation(s), s).toBe('reserved')
    expect(externalSubViolation(TOO_LONG)).toBe('too-long')
    // FGA limits the whole user string in bytes (507, minus the 11-byte prefix = 496), so the check
    // counts UTF-8 bytes.
    expect(externalSubViolation('x'.repeat(496)), 'exactly 496 fits under the prefix budget').toBeNull()
    expect(externalSubViolation('x'.repeat(497)), '497 ASCII bytes is too long').toBe('too-long')
    expect(externalSubViolation('あ'.repeat(200)), '200 chars / 600 UTF-8 bytes').toBe('too-long')
    // Whitespace is rejected here, before FGA sees it.
    for (const bad of ['', 'has space', 'tab\tsub', 'nl\nsub']) {
      expect(externalSubViolation(bad), JSON.stringify(bad)).toBe('malformed')
    }
    for (const ok of ['a', 'alice', 'xwdel_1', 'WDEL_x' /* lowercase grammar */, 'wc123_x' /* only 3 hex */, 'WC00000000_x' /* mint grammar is lowercase */, 'oauth2|google-oauth2|1234']) {
      expect(externalSubViolation(ok), ok).toBeNull()
    }
  })

  // Namespacing connections legitimately create reserved-prefix rows, so check only the subs this
  // suite asserted.
  it('no reserved sub enters members from an external claim', async () => {
    const claimed = await adminPool<{ sub: string }[]>`
      SELECT sub FROM members WHERE tenant_id = ${TENANT} AND sub = ANY(${[...RESERVED, TOO_LONG]})`
    expect(claimed, 'every entry point refused these').toEqual([])
  })

  // Make the reserved sub a member first, so only the reserved check can refuse it.
  it('login upsert answers a reserved sub like a non-member', async () => {
    const member = [...RESERVED, TOO_LONG].map((sub) => ({ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` }))
    const { writeTuples, deleteTuples } = await import('@wikistead/authz')
    await writeTuples(fgaClient, member)
    try {
      for (const sub of [...RESERVED, TOO_LONG]) {
        await expect(establishMemberSession({ db, fga: fgaClient, valkey }, { id: TENANT, plan: 'business', seatQuantity: null }, { sub }))
          .rejects.toMatchObject({ statusCode: 403, message: 'not a member of this tenant' })
        expect((await adminPool<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${TENANT} AND sub = ${sub}`).length,
          'refused before the row upsert').toBe(0)
      }
    } finally {
      await deleteTuples(fgaClient, member).catch(() => {})
    }
  }, 60_000)

  it('invite acceptance returns false and leaves the invite pending', async () => {
    const { token } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: `rsubs-${STAMP}@t.test`, role: 'member', seatQuantity: null })
    expect(await acceptInvite({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, { sub: RESERVED[0]! })).toBe(false)
    const [inv] = await adminPool<{ status: string }[]>`SELECT status FROM invites WHERE tenant_id = ${TENANT} AND email = ${`rsubs-${STAMP}@t.test`}`
    expect(inv!.status, 'not consumed').toBe('pending')
  }, 60_000)

  it('provisioning rejects a reserved admin sub with 400', async () => {
    await expect(provisionTenant(fgaClient, { slug: `rsubs-${STAMP}`, admin: { sub: RESERVED[1]! } }))
      .rejects.toMatchObject({ statusCode: 400 })
    expect((await adminPool<{ id: string }[]>`SELECT id FROM tenants WHERE slug = ${`rsubs-${STAMP}`}`).length, 'no tenant seated').toBe(0)
  }, 60_000)

  it('a reserved sub never becomes the first admin', async () => {
    // `provisionTenant` calls `assertExternalSub` before any member-count decision, which also covers
    // first-admin setup.
    const slug = `rsubsb-${STAMP}`
    await expect(
      provisionTenant(fgaClient, { slug, admin: { sub: RESERVED[0]! } }),
      'a reserved-prefix sub never seats an admin through the surviving entrance either',
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(
      (await adminPool`SELECT id FROM tenants WHERE slug = ${slug}`).length,
      'and no tenant is left behind by the refusal',
    ).toBe(0)
  }, 60_000)

  // A reserved prefix alone is not refused at MCP, because namespaced members carry `wc<conn8>_`.
  // Membership decides. The member case is covered in mcp-connection-gate.
  it('MCP broker refuses a reserved-prefix sub that is not a member', async () => {
    // Dropping the prefix check must not admit strangers.
    const token = await mintConnectedMcpToken(adminPool, { tenantId: TENANT, sub: RESERVED[0]!, scopes: ['read'] })
    const res = await app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: 'dev.localhost', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(res.statusCode, 'a non-member is refused').toBe(401)
  }, 60_000)

  it('the auth-provider extension point covers every provider', async () => {
    const { registerAuthProvider, resetAuthProviders } = await import('@wikistead/hooks')
    const { writeTuples, deleteTuples } = await import('@wikistead/authz')
    const tuple = [{ user: `user:${RESERVED[0]!}`, relation: 'member', object: `tenant:${TENANT}` }]
    await writeTuples(fgaClient, tuple)
    registerAuthProvider({ name: 'rsubs-dummy', verify: async (token) => (token === 'rsubs-vouched' ? { sub: RESERVED[0]!, groups: [] } : null) })
    try {
      const res = await app.inject({
        method: 'GET', url: '/me/capabilities',
        headers: { host: 'dev.localhost', authorization: 'Bearer rsubs-vouched' },
      })
      expect(res.statusCode, 'a provider cannot admit a reserved sub').toBe(401)
    } finally {
      resetAuthProviders()
      await deleteTuples(fgaClient, tuple).catch(() => {})
    }
  }, 60_000)
  // A member under a tombstone sub would inherit a deleted person's authorship.
  it('invite, provisioning and MCP refuse a `wdel_` subject', async () => {
    const email = `rsubs-wdel-${STAMP}@t.test`
    const { token } = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null })
    expect(await acceptInvite({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, { sub: TOMBSTONE })).toBe(false)
    const [inv] = await adminPool<{ status: string }[]>`SELECT status FROM invites WHERE tenant_id = ${TENANT} AND email = ${email}`
    expect(inv!.status, 'not consumed').toBe('pending')
    const slug = `rsubsw-${STAMP}`
    await expect(provisionTenant(fgaClient, { slug, admin: { sub: TOMBSTONE } })).rejects.toMatchObject({ statusCode: 400 })
    expect((await adminPool`SELECT id FROM tenants WHERE slug = ${slug}`).length, 'no tenant seated').toBe(0)
    const mcp = await mintConnectedMcpToken(adminPool, { tenantId: TENANT, sub: TOMBSTONE, scopes: ['read'] })
    const res = await app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: 'dev.localhost', authorization: `Bearer ${mcp}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(res.statusCode).toBe(401)
  }, 60_000)
})
