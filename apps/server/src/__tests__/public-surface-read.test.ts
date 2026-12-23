// GET /public-surface lets any member read the publish-to-web switch (only that boolean). Other
// workspaces, anonymous callers and guests are refused, and the admin route stays admin-only.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const MEMBER = 'pubsurface-member'
let app: FastifyInstance
let pt: PrivateTenant
let other: PrivateTenant

const read = (headers: Record<string, string>, host = pt.H.host) =>
  app.inject({ method: 'GET', url: '/public-surface', headers: { host, ...headers } })
const setSwitch = (on: boolean) =>
  admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${pt.id}, ${on})
        ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = ${on}`

beforeAll(async () => {
  pt = await privateTenant(admin, 'tpubsurfacea')
  other = await privateTenant(admin, 'tpubsurfaceb')
  await ensureMembers(pt.id, [MEMBER])
  app = await buildApp(); await app.ready()
}, 30_000)
afterAll(async () => {
  await deleteTuples(fgaClient, memberTuples(pt.id, [MEMBER])).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id = ${pt.id}`.catch(() => {})
  await app.close(); await valkey.quit()
  await pt.dispose().catch(() => {}); await other.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 30_000)

describe('GET /public-surface', () => {
  it('a plain member (not an admin) reads the switch, and nothing but the switch', async () => {
    const sid = await createSession(valkey, { tenantId: pt.id, sub: MEMBER })
    const cookie = { cookie: `${SESSION_COOKIE}=${sid}` }

    await setSwitch(false)
    const off = await read(cookie)
    expect(off.statusCode).toBe(200)
    expect(off.json()).toEqual({ publicEnabled: false })

    await setSwitch(true)
    const on = await read(cookie)
    expect(on.statusCode).toBe(200)
    expect(on.json(), 'one boolean, no other tenant setting').toEqual({ publicEnabled: true })

    const adminRoute = await app.inject({ method: 'GET', url: '/admin/public-settings', headers: { host: pt.H.host, ...cookie } })
    expect(adminRoute.statusCode, 'the admin route stays admin-only').toBe(403)
  })

  it("reads only the workspace the Host names and ignores another workspace's session", async () => {
    await setSwitch(true)
    const sid = await createSession(valkey, { tenantId: other.id, sub: 'dev-user' })
    const crossed = await read({ cookie: `${SESSION_COOKIE}=${sid}` })
    expect(crossed.statusCode).toBe(401)
    expect(JSON.stringify(crossed.json())).not.toContain('publicEnabled')
  })

  it('an unauthenticated caller is refused', async () => {
    expect((await read({})).statusCode).toBe(401)
  })

  it('a share-link guest token is refused because a guest is no member', async () => {
    await setSwitch(true)
    for (const capability of ['view', 'edit'] as const) {
      const guest = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 600 }, {
        tenantId: pt.id, shareLinkId: '00000000-0000-0000-0000-000000001753', resource: { type: 'page', id: '00000000-0000-0000-0000-000000001753' },
        capability, anonId: 'anon:000000001753',
      })
      const r = await read({ authorization: `Bearer ${guest}` })
      expect(r.statusCode, `guest ${capability} token`).toBe(401)
      expect(JSON.stringify(r.json())).not.toContain('publicEnabled')
    }
  })
})
