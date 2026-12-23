// The success cases inject a TXT resolver, since no record can be published for the test domain.
// The setup file imports the app before module mocks register, so the DNS module cannot be mocked.
// `.example` never resolves, so the failure cases need no stub.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { promises as dnsPromises } from 'node:dns'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { verifyCustomDomain } from '../routes/custom-domains.js'
import { CHALLENGE_PREFIX } from '../auth/dns-challenge.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import IORedis from 'ioredis'
import { createSession, destroyMemberSessions } from '../auth/session.js'

const valkey = new IORedis(TEST_VALKEY_URL)
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const DOMAIN = `wiki-verify-${STAMP}.example`
const TOKEN = `tok-${STAMP}`
let pt: PrivateTenant
let app: FastifyInstance
let db: TenantDb

// Verifying also ends member sessions, so the route requires `acknowledgePasskeyLoss` (409). Send it
// to reach the DNS check.
const verify = () =>
  app.inject({ method: 'POST', url: `/admin/custom-domains/${DOMAIN}/verify`, headers: pt.H, payload: JSON.stringify({ acknowledgePasskeyLoss: true }) })
/** A resolver result containing the token, as if the owner had published it. */
const published = async () => [[TOKEN]] as string[][]
const listed = async () => {
  const res = await app.inject({ method: 'GET', url: '/admin/custom-domains', headers: pt.AUTH })
  return (res.json() as { domains: { domain: string; status: string }[] }).domains
}
const rowStatus = async () => {
  const [r] = await adminPool<{ status: string }[]>`SELECT status FROM custom_domains WHERE domain = ${DOMAIN}`
  return r?.status
}
const mappedDomain = async () => {
  const [r] = await adminPool<{ custom_domain: string | null }[]>`SELECT custom_domain FROM tenants WHERE id = ${pt.id}`
  return r?.custom_domain
}

beforeAll(async () => {
  pt = await privateTenant(adminPool, 'tdomverify')
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb({ id: pt.id, slug: pt.slug, plan: 'business', isolation: 'logical' } as Tenant)
}, 180_000)

beforeEach(async () => {
  await adminPool`DELETE FROM custom_domains WHERE domain = ${DOMAIN}`.catch(() => {})
  await adminPool`UPDATE tenants SET custom_domain = NULL WHERE id = ${pt.id}`.catch(() => {})
  await adminPool`INSERT INTO custom_domains (tenant_id, domain, verification_token, status)
                  VALUES (${pt.id}, ${DOMAIN}, ${TOKEN}, 'pending')`
})

afterAll(async () => {
  await adminPool`DELETE FROM custom_domains WHERE domain = ${DOMAIN}`.catch(() => {})
  await adminPool`UPDATE tenants SET custom_domain = NULL WHERE id = ${pt.id}`.catch(() => {})
  await pt.dispose()
  await db.release()
  await app.close()
  await valkey.quit()
  await adminPool.end()
  await pool.end()
}, 120_000)

describe('verify route errors', () => {
  it('returns code not_verified for a missing DNS record', async () => {
    const res = await verify()
    expect(res.statusCode, res.body).toBe(400)
    const body = res.json() as { code?: string }
    // The screen branches on this string to distinguish a missing record from other errors.
    expect(body.code, `the body was ${res.body}`).toBe('not_verified')
  })

  it('a refusal leaves the row pending and no host resolving', async () => {
    await verify()
    expect(await rowStatus()).toBe('pending')
    expect(await mappedDomain()).toBeNull()
  })
})

describe('successful verification', () => {
  it('marks the domain verified and points host resolution to it', async () => {
    expect((await listed())[0]).toMatchObject({ domain: DOMAIN, status: 'pending' })
    await verifyCustomDomain(db, { tenantId: pt.id, domain: DOMAIN }, { resolveTxt: published })
    expect(await rowStatus()).toBe('verified')
    // The screen renders from the list route.
    expect((await listed())[0]).toMatchObject({ domain: DOMAIN, status: 'verified' })
    // Host-to-tenant resolution reads `tenants.custom_domain`.
    expect(await mappedDomain()).toBe(DOMAIN)
  })

  // The session sweep is inside verifyCustomDomain (opts.valkey), so it is checked here where a
  // verification actually succeeds.
  it('ends every member session when verification commits', async () => {
    // Clear stale sessions left by other runs for this shared sub.
    await destroyMemberSessions(valkey, pt.id, 'dev-user')
    await createSession(valkey, { tenantId: pt.id, sub: 'dev-user', door: 'local' })
    expect(await valkey.smembers(`member-sess:${pt.id}:dev-user`), 'session created').toHaveLength(1)
    await verifyCustomDomain(db, { tenantId: pt.id, domain: DOMAIN }, { resolveTxt: published, valkey })
    expect(await valkey.smembers(`member-sess:${pt.id}:dev-user`), 'sessions ended').toHaveLength(0)
  })

  // `opts.valkey` is optional, so also check that the HTTP route passes it through.
  it('the HTTP route also ends every member session', async () => {
    const dnsSpy = vi.spyOn(dnsPromises, 'resolveTxt').mockImplementation(async (name: string) =>
      name === `${CHALLENGE_PREFIX}.${DOMAIN}`
        ? [[TOKEN]]
        : Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
    )
    try {
      await destroyMemberSessions(valkey, pt.id, 'dev-user')
      await createSession(valkey, { tenantId: pt.id, sub: 'dev-user', door: 'local' })
      expect(await valkey.smembers(`member-sess:${pt.id}:dev-user`), 'session created').toHaveLength(1)

      const res = await verify()
      expect(res.statusCode, res.body).toBe(204)
      expect(
        await valkey.smembers(`member-sess:${pt.id}:dev-user`),
        'ended by the route the browser actually calls, not a direct function call',
      ).toHaveLength(0)
    } finally {
      dnsSpy.mockRestore()
    }
  })
})
