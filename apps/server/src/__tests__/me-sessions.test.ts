import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { createSession, readSession, sessionHandle, SESSION_COOKIE } from '../auth/session.js'
import { acquireTenantDb } from '../db/index.js'
import { createApiKey } from '../routes/api-keys.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let A: PrivateTenant
let B: PrivateTenant
const OTHER = 'sess-other-member'

// What a browser sends from the app itself: the cookie and `Sec-Fetch-Site: same-origin`.
const cookie = (host: string, sid: string, site = 'same-origin') =>
  ({ host, cookie: `${SESSION_COOKIE}=${sid}`, 'sec-fetch-site': site })
const mine = (tenantId: string) => createSession(app.valkey, { tenantId, sub: 'dev-user', door: 'local' })

beforeAll(async () => {
  A = await privateTenant(adminPool, 'tsessa')
  B = await privateTenant(adminPool, 'tsessb')
  await adminPool`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${OTHER}, ${'other@tsessa.test'}, 'member')
                  ON CONFLICT (tenant_id, sub) DO NOTHING`
  app = await buildApp(); await app.ready()
}, 180_000)

afterAll(async () => {
  for (const t of [A, B]) {
    await app.valkey.del(`member-sess:${t.id}:dev-user`, `member-sess:${t.id}:${OTHER}`).catch(() => {})
  }
  await adminPool`DELETE FROM members WHERE tenant_id = ${A.id} AND sub = ${OTHER}`.catch(() => {})
  await A.dispose(); await B.dispose()
  await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('GET /me/sessions', () => {
  it('lists own sessions in this tenant, marking the current one, with no sid', async () => {
    const current = await mine(A.id)
    const second = await mine(A.id)
    const otherMembers = await createSession(app.valkey, { tenantId: A.id, sub: OTHER })
    const otherTenant = await mine(B.id)

    const res = await app.inject({ method: 'GET', url: '/me/sessions', headers: cookie(A.slug + '.localhost', current) })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { sessions: { id: string; current: boolean; door: string }[] }
    const ids = body.sessions.map((s) => s.id)
    expect(ids).toContain(sessionHandle(current))
    expect(ids).toContain(sessionHandle(second))
    expect(ids, 'another member\'s session is not listed').not.toContain(sessionHandle(otherMembers))
    expect(ids, 'my own session in another tenant is not listed').not.toContain(sessionHandle(otherTenant))
    expect(body.sessions[0]!.id, 'the current session sorts first').toBe(sessionHandle(current))
    expect(body.sessions.filter((s) => s.current)).toHaveLength(1)
    for (const sid of [current, second, otherMembers, otherTenant]) {
      expect(res.body.includes(sid), 'no sid appears anywhere in the response').toBe(false)
    }
  })

  it('refuses a bearer credential because it is not a browser session', async () => {
    const res = await app.inject({ method: 'GET', url: '/me/sessions', headers: A.AUTH })
    expect(res.statusCode).toBe(404)
  })
})

describe('DELETE /me/sessions/:id', () => {
  it('signs out one of the caller\'s other sessions', async () => {
    const current = await mine(A.id)
    const doomed = await mine(A.id)
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(doomed)}`, headers: cookie(A.slug + '.localhost', current) })
    expect(res.statusCode, res.body).toBe(204)
    expect(await readSession(app.valkey, doomed)).toBeNull()
    expect(await readSession(app.valkey, current)).not.toBeNull()
  })

  it('cannot reach another member\'s session in the same tenant (404, and it stays alive)', async () => {
    const current = await mine(A.id)
    const victim = await createSession(app.valkey, { tenantId: A.id, sub: OTHER })
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(victim)}`, headers: cookie(A.slug + '.localhost', current) })
    expect(res.statusCode).toBe(404)
    expect(await readSession(app.valkey, victim)).not.toBeNull()
  })

  it('cannot reach the caller\'s own session in another tenant (404, and it stays alive)', async () => {
    const current = await mine(A.id)
    const elsewhere = await mine(B.id)
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(elsewhere)}`, headers: cookie(A.slug + '.localhost', current) })
    expect(res.statusCode).toBe(404)
    expect(await readSession(app.valkey, elsewhere)).not.toBeNull()
  })

  it('does not accept the raw sid as a handle', async () => {
    const current = await mine(A.id)
    const other = await mine(A.id)
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${encodeURIComponent(other)}`, headers: cookie(A.slug + '.localhost', current) })
    expect(res.statusCode).toBe(404)
    expect(await readSession(app.valkey, other)).not.toBeNull()
  })

  it('refuses the current session (that is the sign-out button)', async () => {
    const current = await mine(A.id)
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(current)}`, headers: cookie(A.slug + '.localhost', current) })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { code: string }).code).toBe('current_session')
    expect(await readSession(app.valkey, current)).not.toBeNull()
  })

  it('refuses a bearer credential', async () => {
    const target = await mine(A.id)
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(target)}`, headers: A.AUTH })
    expect(res.statusCode).toBe(404)
    expect(await readSession(app.valkey, target)).not.toBeNull()
  })
})

describe('POST /me/sessions/sign-out-others', () => {
  it('ends every other session of the caller here, and nobody else\'s', async () => {
    const current = await mine(A.id)
    const mineA = await mine(A.id)
    const otherMembers = await createSession(app.valkey, { tenantId: A.id, sub: OTHER })
    const mineB = await mine(B.id)
    const res = await app.inject({ method: 'POST', url: '/me/sessions/sign-out-others', headers: { ...cookie(A.slug + '.localhost', current), 'content-type': 'application/json' }, payload: '{}' })
    expect(res.statusCode, res.body).toBe(204)
    expect(await readSession(app.valkey, current), 'the session that asked survives').not.toBeNull()
    expect(await readSession(app.valkey, mineA)).toBeNull()
    expect(await readSession(app.valkey, otherMembers), 'another member is untouched').not.toBeNull()
    expect(await readSession(app.valkey, mineB), 'my session in another tenant is untouched').not.toBeNull()
  })

  it('refuses a bearer credential and ends nothing', async () => {
    const s = await mine(A.id)
    const res = await app.inject({ method: 'POST', url: '/me/sessions/sign-out-others', headers: { ...A.AUTH, 'content-type': 'application/json' }, payload: '{}' })
    expect(res.statusCode).toBe(404)
    expect(await readSession(app.valkey, s)).not.toBeNull()
  })

  it('leaves the member\'s API keys working, since they are not sessions', async () => {
    const db = await acquireTenantDb({ id: A.id, slug: A.slug, plan: 'business', isolation: 'logical' } as Tenant)
    let key: string
    try {
      key = (await createApiKey(db, { tenantId: A.id, plan: 'business', ownerUserId: 'dev-user', name: 'sess-signout-key' })).plaintext
    } finally { await db.release() }
    const asKey = { host: `${A.slug}.localhost`, authorization: `Bearer ${key}` }
    expect((await app.inject({ method: 'GET', url: '/v1/me/factors', headers: asKey })).statusCode, 'the key works before').toBe(200)
    const current = await mine(A.id)
    await mine(A.id)
    const res = await app.inject({ method: 'POST', url: '/me/sessions/sign-out-others', headers: { ...cookie(`${A.slug}.localhost`, current), 'content-type': 'application/json' }, payload: '{}' })
    expect(res.statusCode, res.body).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/v1/me/factors', headers: asKey })).statusCode, 'and after').toBe(200)
    await adminPool`DELETE FROM api_keys WHERE tenant_id = ${A.id} AND name = 'sess-signout-key'`.catch(() => {})
  })
})

describe('a request that is not from the app itself', () => {
  // SameSite=Lax still allows a sibling subdomain to send the cookie, so same-origin proof is required.
  for (const site of ['same-site', 'cross-site']) {
    it(`refuses sign-out-others from ${site} and ends nothing`, async () => {
      const current = await mine(A.id)
      const other = await mine(A.id)
      const res = await app.inject({ method: 'POST', url: '/me/sessions/sign-out-others', headers: cookie(`${A.slug}.localhost`, current, site) })
      expect(res.statusCode).toBe(403)
      expect(await readSession(app.valkey, other)).not.toBeNull()
    })

    it(`refuses a single sign-out from ${site} and ends nothing`, async () => {
      const current = await mine(A.id)
      const other = await mine(A.id)
      const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(other)}`, headers: cookie(`${A.slug}.localhost`, current, site) })
      expect(res.statusCode).toBe(403)
      expect(await readSession(app.valkey, other)).not.toBeNull()
    })

    it(`refuses the list from ${site}`, async () => {
      const current = await mine(A.id)
      const res = await app.inject({ method: 'GET', url: '/me/sessions', headers: cookie(`${A.slug}.localhost`, current, site) })
      expect(res.statusCode).toBe(403)
    })
  }

  it('refuses a request with no same-origin proof at all', async () => {
    const current = await mine(A.id)
    const other = await mine(A.id)
    const res = await app.inject({ method: 'POST', url: '/me/sessions/sign-out-others', headers: { host: `${A.slug}.localhost`, cookie: `${SESSION_COOKIE}=${current}` } })
    expect(res.statusCode).toBe(403)
    expect(await readSession(app.valkey, other)).not.toBeNull()
  })

  it('accepts an Origin header naming this host when Sec-Fetch-Site is absent', async () => {
    const current = await mine(A.id)
    const host = `${A.slug}.localhost`
    const res = await app.inject({ method: 'GET', url: '/me/sessions', headers: { host, cookie: `${SESSION_COOKIE}=${current}`, origin: `http://${host}` } })
    expect(res.statusCode, res.body).toBe(200)
  })
})

describe('a tampered index entry', () => {
  // Another member's sid planted in the caller's index. Each delete checks the session body.
  it('DELETE by its handle deletes nothing', async () => {
    const current = await mine(A.id)
    const victim = await createSession(app.valkey, { tenantId: A.id, sub: OTHER })
    await app.valkey.sadd(`member-sess:${A.id}:dev-user`, victim)
    const res = await app.inject({ method: 'DELETE', url: `/me/sessions/${sessionHandle(victim)}`, headers: cookie(`${A.slug}.localhost`, current) })
    expect(res.statusCode).toBe(404)
    expect(await readSession(app.valkey, victim)).not.toBeNull()
  })

  it('sign-out-others deletes nothing that is not mine, in this tenant or another', async () => {
    const current = await mine(A.id)
    const victim = await createSession(app.valkey, { tenantId: A.id, sub: OTHER })
    const elsewhere = await mine(B.id)
    await app.valkey.sadd(`member-sess:${A.id}:dev-user`, victim, elsewhere)
    const res = await app.inject({ method: 'POST', url: '/me/sessions/sign-out-others', headers: cookie(`${A.slug}.localhost`, current) })
    expect(res.statusCode, res.body).toBe(204)
    expect(await readSession(app.valkey, victim), 'another member\'s session survives').not.toBeNull()
    expect(await readSession(app.valkey, elsewhere), 'my session in another tenant survives').not.toBeNull()
    expect(await app.valkey.sismember(`member-sess:${A.id}:dev-user`, victim), 'the planted entry is dropped from my index').toBe(0)
  })

  it('the list does not show it', async () => {
    const current = await mine(A.id)
    const victim = await createSession(app.valkey, { tenantId: A.id, sub: OTHER })
    await app.valkey.sadd(`member-sess:${A.id}:dev-user`, victim)
    const res = await app.inject({ method: 'GET', url: '/me/sessions', headers: cookie(`${A.slug}.localhost`, current) })
    expect((res.json() as { sessions: { id: string }[] }).sessions.map((s) => s.id)).not.toContain(sessionHandle(victim))
  })
})
