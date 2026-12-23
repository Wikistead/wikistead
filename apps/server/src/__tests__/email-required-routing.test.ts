import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `emailreq-${STAMP}`
const HOST = `${SLUG}.localhost`
const ADMIN_SUB = `emailreq-admin-${STAMP}`
const CLIENT_ID = 'wikistead-emailreq'
const EXT_NO_EMAIL = `emailreq-noemail-${STAMP}` // no email claim
const EXT_WITH_EMAIL = `emailreq-hasemail-${STAMP}`
const EMAIL = `emailreq-real-${STAMP}@e2e.test`

let app: FastifyInstance
let issuer: TestIssuer
let tenantId = ''
let connId = ''

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  // The refusal happens at auto-enrolment, so the policy must admit the sign-in.
  await admin`INSERT INTO tenant_settings (tenant_id, enroll_policy) VALUES (${tenantId}, 'open')
              ON CONFLICT (tenant_id) DO UPDATE SET enroll_policy = 'open'`
  connId = randomUUID()
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 0, true, 'Connection')`
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

// Runs /auth/login, the IdP and /auth/callback, returning the callback response.
async function login() {
  const start = await app.inject({ method: 'GET', url: `/auth/login?connection=${connId}`, headers: { host: HOST } })
  expect(start.statusCode).toBe(302)
  const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: HOST } })
}

describe('email_required in the HTTP callback', () => {
  it('a sign-in without an email claim gets error=email_required', async () => {
    issuer.setSubject(EXT_NO_EMAIL)
    const res = await login()
    expect(res.statusCode).toBe(302)
    expect(res.headers.location, 'redirects with email_required').toBe('/login?error=email_required')
    expect(String(res.headers['set-cookie'] ?? ''), 'no session').not.toContain(`${SESSION_COOKIE}=`)
    const rows = await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${tenantId} AND sub = ${EXT_NO_EMAIL}`
    expect(rows.length, 'no member created').toBe(0)
  }, 60_000)

  it('a subject with an email claim auto-enrols on the same connection', async () => {
    issuer.setSubject(EXT_WITH_EMAIL, { email: EMAIL })
    const res = await login()
    expect(res.statusCode).toBe(302)
    expect(res.headers.location, 'no error').not.toMatch(/error=/)
    expect(String(res.headers['set-cookie'] ?? ''), 'session set').toContain(`${SESSION_COOKIE}=`)
  }, 60_000)
})
