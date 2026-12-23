// The address-taken refusal over the full /auth/login → IdP → /auth/callback round trip: the same
// external subject and email arriving through a second connection redirects to
// `/login?error=address_taken` instead of creating a second member.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { subjectPrefixFor } from '../routes/admin-connections.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `addrtaken-${STAMP}`
const HOST = `${SLUG}.localhost`
const ADMIN_SUB = `addrtaken-admin-${STAMP}`
const CLIENT_ID = 'wikistead-addrtaken'
const EXT = `addrtaken-ext-${STAMP}` // the external subject both connections authenticate
const EMAIL = `addrtaken-collide-${STAMP}@e2e.test`

let app: FastifyInstance
let issuer: TestIssuer
let tenantId = ''

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  // The refusal happens during auto-enrolment, so the policy must admit the sign-in.
  await admin`INSERT INTO tenant_settings (tenant_id, enroll_policy) VALUES (${tenantId}, 'open')
              ON CONFLICT (tenant_id) DO UPDATE SET enroll_policy = 'open'`
  const connA = randomUUID()
  const connB = randomUUID()
  // connA mints a namespaced sub (subject_prefix set). connB is a legacy raw-sub connection, so the
  // same external subject arrives through two genuinely different connections.
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label, subject_prefix)
    VALUES (${connA}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 0, true, 'Connection A', ${subjectPrefixFor(connA)})`
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label, subject_prefix)
    VALUES (${connB}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 1, true, 'Connection B', NULL)`
  app = await buildApp()
  await app.ready()
  issuer.setSubject(EXT, { email: EMAIL })
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM members WHERE tenant_id = ${tenantId}`.catch(() => {})
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

// /auth/login → IdP → /auth/callback. Returns the callback response without following its redirect.
async function login(connection: string) {
  const start = await app.inject({ method: 'GET', url: `/auth/login?connection=${connection}`, headers: { host: HOST } })
  expect(start.statusCode).toBe(302)
  const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: HOST } })
}

describe('address_taken on the sign-in callback', () => {
  it('refuses the same address through a second connection with error=address_taken', async () => {
    const [connA, connB] = (await admin<{ id: string; sort: number }[]>`
      SELECT id, sort FROM tenant_oidc WHERE tenant_id = ${tenantId} ORDER BY sort`).map((r) => r.id)

    const first = await login(connA!)
    expect(first.statusCode).toBe(302)
    expect(first.headers.location, 'the first sign-in succeeds').not.toMatch(/error=/)
    expect(String(first.headers['set-cookie'] ?? ''), 'a real session for the first sign-in').toContain(`${SESSION_COOKIE}=`)

    const second = await login(connB!)
    expect(second.statusCode).toBe(302)
    expect(second.headers.location, 'specific error, not the generic "access"').toBe('/login?error=address_taken')
    expect(String(second.headers['set-cookie'] ?? ''), 'no session for the refused sign-in').not.toContain(`${SESSION_COOKIE}=`)

    const rows = await admin<{ sub: string }[]>`SELECT sub FROM members WHERE tenant_id = ${tenantId} AND lower(email) = ${EMAIL.toLowerCase()}`
    expect(rows.length, 'no second member created').toBe(1)
  }, 60_000)
})
