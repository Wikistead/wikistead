import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { looksLikeMemberCollabToken } from '@wikistead/auth'
import { buildApp } from '../app.js'
import { establishMemberSession, createSession, readSession, destroySession, sessionCookieOptions, SESSION_COOKIE } from '../auth/session.js'
import type { Tenant } from '@wikistead/types'

const valkey = new IORedis(TEST_VALKEY_URL)
const MEMBER = 'sess-member-c2'
const STRANGER = 'sess-stranger-c2'
const ADMIN_SUB = 'sess-admin-c2'

let tenant: Tenant
let db: TenantDb
let app: FastifyInstance

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp()
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${tenant.id}` }]).catch(() => {})
  await deleteTuples(fgaClient, [
    { user: `user:${ADMIN_SUB}`, relation: 'member', object: `tenant:${tenant.id}` },
    { user: `user:${ADMIN_SUB}`, relation: 'admin', object: `tenant:${tenant.id}` },
  ]).catch(() => {})
  await db.sql`DELETE FROM members WHERE sub IN (${MEMBER}, ${STRANGER}, ${ADMIN_SUB})`.catch(() => {})
  await db.release()
  await valkey.quit()
  await pool.end()
})

// ── A verified identity is not membership ─────────────────────────────────
describe('the establishMemberSession membership gate', () => {
  it('rejects a subject that is not a tenant member (un-invited)', async () => {
    // STRANGER has no tenant#member tuple.
    await expect(
      establishMemberSession({ db, fga: fgaClient, valkey }, { id: tenant.id, plan: 'free', seatQuantity: null }, { sub: STRANGER, email: 's@x.test' }),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('accepts a provisioned member and creates a session + upserts the profile', async () => {
    await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${tenant.id}` }])
    const sid = await establishMemberSession({ db, fga: fgaClient, valkey }, { id: tenant.id, plan: 'free', seatQuantity: null }, { sub: MEMBER, email: 'm@x.test', name: 'M' })
    const sess = await readSession(valkey, sid)
    expect(sess).toMatchObject({ tenantId: tenant.id, sub: MEMBER })
    const [row] = await db.sql<{ email: string }[]>`SELECT email FROM members WHERE sub = ${MEMBER}`
    expect(row.email).toBe('m@x.test')
    await destroySession(valkey, sid)
  })
})

// ── Host-only cookie, so it never reaches another tenant ─────────────────
describe('session cookie hardening', () => {
  it('cookie options are host-only (no domain), httpOnly, sameSite=lax', () => {
    const o = sessionCookieOptions({ headers: {}, protocol: 'http' })
    expect(o).not.toHaveProperty('domain') // host-only
    expect(o.httpOnly).toBe(true)
    expect(o.sameSite).toBe('lax')
  })

  // Not NODE_ENV: production images also run without TLS, where a browser drops a Secure cookie.
  it('secure tracks the request protocol, not NODE_ENV', () => {
    expect(sessionCookieOptions({ headers: {}, protocol: 'http' }).secure, 'plain HTTP must not get Secure').toBe(false)
    expect(sessionCookieOptions({ headers: {}, protocol: 'https' }).secure).toBe(true)
    // Behind a trusted proxy, X-Forwarded-Proto carries the client-facing scheme.
    expect(sessionCookieOptions({ headers: { 'x-forwarded-proto': 'https' }, protocol: 'http' }).secure).toBe(true)
    expect(sessionCookieOptions({ headers: { 'x-forwarded-proto': 'http' }, protocol: 'http' }).secure).toBe(false)
  })
})

// ── A cross-tenant cookie is rejected with its own reason ─────────────────
describe('cross-tenant session cookie', () => {
  it('rejects a tenant_acme session on the dev host and clears the cookie', async () => {
    const acmeSid = await createSession(valkey, { tenantId: 'tenant_acme', sub: 'acme-user-c2' })

    const res = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${acmeSid}` },
    })

    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ error: 'session tenant mismatch' })
    const setCookie = String(res.headers['set-cookie'] ?? '')
    expect(setCookie).toContain(SESSION_COOKIE) // cleared

    // with no cookie at all: the generic 401
    const bare = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: 'dev.localhost' } })
    expect(bare.statusCode).toBe(401)
    expect(bare.json()).toMatchObject({ error: 'unauthorized' })

    await destroySession(valkey, acmeSid)
  })
})

// ── /auth/me and logout ──────────────────────────────────────────────────────
describe('session endpoints', () => {
  it('/auth/me returns the member and logout deletes the session and clears the cookie', async () => {
    await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${tenant.id}` }]).catch(() => {})
    const sid = await establishMemberSession({ db, fga: fgaClient, valkey }, { id: tenant.id, plan: 'free', seatQuantity: null }, { sub: MEMBER, email: 'm@x.test' })

    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(me.statusCode).toBe(200)
    // isAdmin is for the UI only. tenantId (from the Host) is used to build the collab room name.
    expect(me.json()).toMatchObject({ sub: MEMBER, isAdmin: false, tenantId: tenant.id })

    const out = await app.inject({ method: 'POST', url: '/auth/logout', headers: { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(out.statusCode).toBe(204)
    expect(String(out.headers['set-cookie'] ?? '')).toContain(SESSION_COOKIE) // cleared
    expect(await readSession(valkey, sid)).toBeNull()
  })

  it('/auth/me reports isAdmin=true for a tenant admin', async () => {
    await writeTuples(fgaClient, [
      { user: `user:${ADMIN_SUB}`, relation: 'member', object: `tenant:${tenant.id}` },
      { user: `user:${ADMIN_SUB}`, relation: 'admin', object: `tenant:${tenant.id}` },
    ]).catch(() => {})
    const sid = await establishMemberSession({ db, fga: fgaClient, valkey }, { id: tenant.id, plan: 'free', seatQuantity: null }, { sub: ADMIN_SUB, email: 'a@x.test' })
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(me.statusCode).toBe(200)
    expect(me.json()).toMatchObject({ sub: ADMIN_SUB, isAdmin: true })
    await destroySession(valkey, sid)
    await deleteTuples(fgaClient, [
      { user: `user:${ADMIN_SUB}`, relation: 'member', object: `tenant:${tenant.id}` },
      { user: `user:${ADMIN_SUB}`, relation: 'admin', object: `tenant:${tenant.id}` },
    ]).catch(() => {})
  })

  it('/auth/collab-token mints a member collab token from the session', async () => {
    await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${tenant.id}` }]).catch(() => {})
    const sid = await establishMemberSession({ db, fga: fgaClient, valkey }, { id: tenant.id, plan: 'free', seatQuantity: null }, { sub: MEMBER, email: 'm@x.test' })
    const res = await app.inject({ method: 'POST', url: '/auth/collab-token', headers: { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { token: string; expiresInSeconds: number }
    expect(looksLikeMemberCollabToken(body.token)).toBe(true)
    expect(body.expiresInSeconds).toBeGreaterThan(0)
    await destroySession(valkey, sid)
  })
})
