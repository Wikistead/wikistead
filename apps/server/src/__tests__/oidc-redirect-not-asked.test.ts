import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient } from '@wikistead/authz'
import { provisionTenant } from '../auth/provisioning.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const SLUG = `oidcr-${STAMP}`
const HOST = `${SLUG}.localhost`
const ADMIN_SUB = `oidcr-admin-${STAMP}`
const CLIENT_ID = 'wikistead-no-redirect'

let app: FastifyInstance
let issuer: TestIssuer
let tenantId = ''
let sid = ''
let valkey: IORedis
const H = () => ({ host: HOST, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' })

beforeAll(async () => {
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  const t = await provisionTenant(fgaClient, { slug: SLUG, admin: { sub: ADMIN_SUB } })
  tenantId = t.tenantId
  app = await buildApp()
  await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
  sid = await createSession(valkey, { tenantId, sub: ADMIN_SUB, role: 'admin' })
}, 60_000)

afterAll(async () => {
  await valkey.quit()
  await app.close()
  await issuer.close()
  await admin`DELETE FROM tenants WHERE id = ${tenantId}`.catch(() => {})
  await admin.end()
  await pool.end()
}, 60_000)

describe('the OIDC redirect URI is derived', () => {
  it('creates a connection with no redirect URI at all, and stores no value', async () => {
    const res = await app.inject({
      method: 'POST', url: '/admin/connections', headers: H(),
      payload: { issuer: issuer.url, clientId: CLIENT_ID, label: 'Corp SSO' },
    })
    expect(res.statusCode, res.body).toBe(201)
    const id = (res.json() as { id: string }).id
    const [row] = await admin<{ redirect_uri: string }[]>`
      SELECT redirect_uri FROM tenant_oidc WHERE id = ${id}`
    // The column still exists and stays empty.
    expect(row?.redirect_uri).toBe('')

    // Issuer and client id are still required.
    const noIssuer = await app.inject({
      method: 'POST', url: '/admin/connections', headers: H(), payload: { clientId: CLIENT_ID, label: 'Corp SSO' },
    })
    expect(noIssuer.statusCode).toBe(400)
  })

  it('sends the derived redirect_uri to the IdP, ignoring whatever the column holds', async () => {
    // A connection whose stored value is deliberately wrong.
    const id = randomUUID()
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups)
      VALUES (${id}, ${tenantId}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile',
              'https://typo.example/wrong-callback', true, 0, true)`

    const res = await app.inject({ method: 'GET', url: `/auth/login?connection=${id}`, headers: { host: HOST } })
    expect(res.statusCode).toBe(302)
    const sent = new URL(res.headers.location as string).searchParams.get('redirect_uri')
    expect(sent, 'the IdP is given the host the browser used, not the stored string').toBe(
      `http://${HOST}/auth/callback`,
    )
    expect(sent).not.toContain('typo.example')
  })
})
