import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `perconn-${STAMP}`
const HOST = `${SLUG}.localhost`
const CLIENT_ID = 'wikistead-perconn'
const ADMIN_SUB = `perconn-admin-${STAMP}`

let app: FastifyInstance
let issuer: TestIssuer
let issuer2: TestIssuer // different issuer, so a named start is distinguishable
let tenantId = ''
let connA = ''
let connB = ''

const insertConn = async (id: string, sort: number, iss: TestIssuer, tenant = tenantId, host = HOST) => {
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort)
    VALUES (${id}, ${tenant}, ${iss.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${host}/auth/callback`}, true, ${sort})`
}

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  issuer2 = await startTestIssuer({ clientId: CLIENT_ID })
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  connA = randomUUID()
  connB = randomUUID()
  await insertConn(connA, 0, issuer)
  await insertConn(connB, 1, issuer2)
  app = await buildApp()
  await app.ready()
  issuer.setSubject(ADMIN_SUB, { email: 'a@perconn.test', name: 'Test Admin' })
  issuer2.setSubject(ADMIN_SUB, { email: 'a@perconn.test', name: 'Test Admin' })
}, 60_000)

afterAll(async () => {
  await app.close()
  await issuer.close()
  await issuer2.close()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

// Start the flow and return the callback path the IdP redirects to.
async function start(connection?: string, host = HOST): Promise<{ status: number; cbPath?: string; authorizeUrl?: string }> {
  const url = '/auth/login' + (connection !== undefined ? `?connection=${encodeURIComponent(connection)}` : '')
  const res = await app.inject({ method: 'GET', url, headers: { host } })
  if (res.statusCode !== 302 || !String(res.headers.location).startsWith('http')) {
    return { status: res.statusCode }
  }
  const authorizeUrl = res.headers.location as string
  const authRes = await fetch(authorizeUrl, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return { status: 302, cbPath: u.pathname + u.search, authorizeUrl }
}
const cb = (path: string, host = HOST) => app.inject({ method: 'GET', url: path, headers: { host } })

describe('per-connection start/callback', () => {
  it('a named second connection uses its own issuer and gets a session', async () => {
    const { status, cbPath, authorizeUrl } = await start(connB)
    expect(status).toBe(302)
    // The legacy first-row pick would use connA's issuer.
    expect(authorizeUrl!.startsWith(issuer2.url), 'authorize at connB\'s issuer').toBe(true)
    expect(authorizeUrl!.startsWith(issuer.url)).toBe(false)
    const res = await cb(cbPath!)
    expect(res.statusCode).toBe(302)
    expect(String(res.headers['set-cookie'] ?? '')).toContain(`${SESSION_COOKIE}=`)
  }, 60_000)

  it('an empty connection parameter is refused, not defaulted', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/login?connection=', headers: { host: HOST } })
    expect(res.statusCode).toBe(404)
  }, 60_000)

  it('disabling the state\'s connection fails the callback despite a sibling', async () => {
    const { status, cbPath } = await start(connB)
    expect(status).toBe(302)
    await admin`UPDATE tenant_oidc SET enabled = false WHERE id = ${connB}`
    try {
      const res = await cb(cbPath!)
      expect(res.statusCode, 'no fallback to connection A').toBe(404)
      expect(res.json()).toMatchObject({ error: 'not found' })
    } finally {
      await admin`UPDATE tenant_oidc SET enabled = true WHERE id = ${connB}`
    }
  }, 60_000)

  it('unknown and SAML connection ids get the unknown-tenant 404', async () => {
    const unknown = await app.inject({ method: 'GET', url: `/auth/login?connection=${randomUUID()}`, headers: { host: HOST } })
    expect(unknown.statusCode).toBe(404)
    const samlId = randomUUID()
    await admin`DELETE FROM tenant_saml WHERE tenant_id = ${tenantId}`
    await admin`INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
      VALUES (${samlId}, ${tenantId}, 'https://idp.example/meta', 'https://idp.example/sso', 'enc', 'sp', 'https://wks/acs', true)`
    try {
      const saml = await app.inject({ method: 'GET', url: `/auth/login?connection=${samlId}`, headers: { host: HOST } })
      // A SAML id has no tenant_oidc row either, so the kind guard is defensive.
      expect(saml.statusCode, 'a SAML connection is not an OIDC start').toBe(404)
      expect(saml.json()).toEqual(unknown.json())
      const noTenant = await app.inject({ method: 'GET', url: '/auth/login', headers: { host: 'nope.localhost' } })
      expect(saml.json(), 'same as unknown tenant').toEqual(noTenant.json())
    } finally {
      await admin`DELETE FROM tenant_saml WHERE id = ${samlId}`
    }
  }, 60_000)

  it('a start without a connection uses the first one', async () => {
    const { status, cbPath } = await start()
    expect(status).toBe(302)
    const res = await cb(cbPath!)
    expect(res.statusCode).toBe(302)
    expect(String(res.headers['set-cookie'] ?? '')).toContain(`${SESSION_COOKIE}=`)
  }, 60_000)
})

// No connection may make a first login an admin.
describe('login never makes anyone admin of an empty tenant', () => {
  const SLUG2 = `noboot-${STAMP}`
  const HOST2 = `${SLUG2}.localhost`
  const BOOT = `noboot-admin-${STAMP}`

  it('an empty tenant stays empty through every enabled connection', async () => {
    // Insert the row only, since provisioning would seed members.
    const t2 = randomUUID()
    await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${t2}, ${SLUG2}, 'business', 'logical')`
    const connA = randomUUID()
    const connB = randomUUID()
    await insertConn(connA, 0, issuer, t2, HOST2)
    await insertConn(connB, 1, issuer2, t2, HOST2)
    issuer.setSubject(BOOT, { email: 'b@perconn.test' })
    issuer2.setSubject(BOOT, { email: 'b@perconn.test' })
    try {
      expect((await admin`SELECT sub FROM members WHERE tenant_id = ${t2}`).length, 'nobody seated yet').toBe(0)
      for (const [name, conn] of [['first', connA], ['second', connB]] as const) {
        const started = await start(conn, HOST2)
        expect(started.status).toBe(302)
        const done = await cb(started.cbPath!, HOST2)
        expect(done.statusCode).toBe(302)
        expect(
          String(done.headers.location),
          `${name} connection: not a member`,
        ).toContain('/login?error=not_member')
        expect(
          (await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${t2}`).length,
          `${name} connection: still nobody seated`,
        ).toBe(0)
      }
    } finally {
      await admin`DELETE FROM tenants WHERE id = ${t2}`.catch(() => {})
    }
  }, 120_000)
})
