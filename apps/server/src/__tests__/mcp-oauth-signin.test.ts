// Connecting an assistant starts at /mcp/oauth/authorize and needs a signed-in member. These tests walk
// it on the real app with each kind of sign-in method, through consent to a token.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const SLUG = 'tmcpsignin'
const TENANT = `tenant_${SLUG}`
const HOST = `${SLUG}.localhost`
const STAMP = Date.now().toString(36)
const PASSWORD = 'a-perfectly-fine-passphrase'
const SUB = `wlocal_mcpsignin-${STAMP}`
const EMAIL = `mcpsignin-${STAMP}@e2e.test`
const REDIRECT = 'https://client.example.test/cb'
const VERIFIER = 'v'.repeat(64)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const CLIENT_ID = 'mcp-signin-idp-client'

let app: FastifyInstance
let db: TenantDb
let pt: PrivateTenant
let issuer: TestIssuer
let clientId: string
const platformIssuer = process.env.PLATFORM_OIDC_ISSUER

const setLocal = (on: boolean) => admin`UPDATE tenant_login_prefs SET local_login_enabled = ${on} WHERE tenant_id = ${TENANT}`

async function addOidc(): Promise<string> {
  const id = randomUUID()
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, label)
    VALUES (${id}, ${TENANT}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${HOST}/auth/callback`}, true, 0, 'Test IdP')`
  return id
}

const cookiesOf = (res: { cookies: { name: string; value: string }[] }) =>
  Object.fromEntries(res.cookies.filter((c) => c.value).map((c) => [c.name, c.value]))

function authorize(cookies: Record<string, string> = {}, host = HOST) {
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: REDIRECT, response_type: 'code', code_challenge: CHALLENGE,
    code_challenge_method: 'S256', scope: 'read', state: 'st',
  })
  return app.inject({ method: 'GET', url: `/mcp/oauth/authorize?${q}`, headers: { host }, cookies })
}

async function passwordSignIn(returnTo: string) {
  const res = await app.inject({
    method: 'POST', url: '/auth/local/login',
    headers: { host: HOST, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    payload: { identifier: EMAIL, password: PASSWORD, returnTo },
  })
  expect(res.statusCode, res.body).toBe(200)
  return { returnTo: (res.json() as { returnTo: string }).returnTo, cookies: cookiesOf(res) }
}

/** From the consent page to an access token. */
async function approve(completePath: string, cookies: Record<string, string>) {
  const page = await app.inject({ method: 'GET', url: completePath, headers: { host: HOST }, cookies })
  expect(page.statusCode, page.body).toBe(200)
  const hidden = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page.body)![1]!
  const consent = await app.inject({
    method: 'POST', url: '/mcp/oauth/consent',
    headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' },
    cookies,
    payload: new URLSearchParams({ req: hidden('req'), nonce: hidden('nonce'), decision: 'approve' }).toString(),
  })
  expect(consent.statusCode, consent.body).toBe(302)
  const code = new URL(consent.headers.location as string).searchParams.get('code')!
  const token = await app.inject({
    method: 'POST', url: '/mcp/oauth/token', headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId, redirect_uri: REDIRECT }).toString(),
  })
  expect(token.statusCode, token.body).toBe(200)
  expect((token.json() as { access_token?: string }).access_token).toBeTruthy()
}

/** The path the authorize redirect asks the sign-in screen to return to. */
function onSignInScreen(res: { statusCode: number; headers: Record<string, unknown> }): string {
  expect(res.statusCode).toBe(302)
  const to = new URL(res.headers.location as string, `http://${HOST}`)
  expect(to.pathname).toBe('/login')
  const returnTo = to.searchParams.get('returnTo')!
  expect(returnTo).toMatch(/^\/mcp\/oauth\/complete\?req=/)
  return returnTo
}

/** Sign in at the external provider, starting from the app's own start URL. */
async function externalSignIn(startUrl: string) {
  issuer.setSubject(`ext-${STAMP}`, { email: `ext-${EMAIL}` })
  const start = await app.inject({ method: 'GET', url: startUrl, headers: { host: HOST } })
  expect(start.statusCode, start.body).toBe(302)
  const atIdp = await fetch(start.headers.location as string, { redirect: 'manual' })
  const back = new URL(atIdp.headers.get('location')!)
  const cb = await app.inject({ method: 'GET', url: back.pathname + back.search, headers: { host: HOST } })
  expect(cb.statusCode, cb.body).toBe(302)
  return { returnTo: cb.headers.location as string, cookies: cookiesOf(cb) }
}

beforeAll(async () => {
  delete process.env.PLATFORM_OIDC_ISSUER
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(admin, SLUG, { plan: 'business' })
  db = await acquireTenantDb({ id: TENANT, slug: SLUG, plan: 'business', isolation: 'logical' } as Tenant)
  await setLocal(true)
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: SUB, email: EMAIL }, 'member', 'invite', 'local'))
  await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               VALUES (${TENANT}, ${SUB}, ${EMAIL}, ${await hashPassword(PASSWORD)})`
  // The person the external provider signs in.
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: `ext-${STAMP}`, email: `ext-${EMAIL}` }, 'member', 'invite', 'local'))
  const reg = await app.inject({ method: 'POST', url: '/mcp/oauth/register', headers: { host: HOST }, payload: { redirect_uris: [REDIRECT], client_name: 'Test' } })
  expect(reg.statusCode, reg.body).toBe(201)
  clientId = (reg.json() as { client_id: string }).client_id
}, 120_000)

afterAll(async () => {
  if (platformIssuer !== undefined) process.env.PLATFORM_OIDC_ISSUER = platformIssuer
  for (const sub of [SUB, `ext-${STAMP}`]) {
    await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
  }
  await db?.release()
  await pt?.dispose()
  await app.close(); await issuer.close(); await admin.end(); await pool.end()
}, 120_000)

describe('connecting an assistant, whatever the workspace signs in with', () => {
  it('password only: the sign-in screen, then consent and a token', async () => {
    const start = await authorize()
    const returnTo = onSignInScreen(start)
    const signedIn = await passwordSignIn(returnTo)
    expect(signedIn.returnTo).toBe(returnTo)
    await approve(signedIn.returnTo, { ...cookiesOf(start), ...signedIn.cookies })
  }, 120_000)

  it('a browser already signed in goes straight to consent', async () => {
    const { cookies } = await passwordSignIn('/')
    const start = await authorize(cookies)
    expect(start.statusCode).toBe(302)
    expect(start.headers.location).toMatch(/^\/mcp\/oauth\/complete\?req=/)
    await approve(start.headers.location as string, { ...cookies, ...cookiesOf(start) })
  }, 120_000)

  it('a session cookie that is not live leads to the sign-in screen', async () => {
    onSignInScreen(await authorize({ [SESSION_COOKIE]: 'no-such-session' }))
  }, 60_000)

  it('one external provider only: straight to it, then consent', async () => {
    await setLocal(false)
    const id = await addOidc()
    try {
      const start = await authorize()
      expect(start.statusCode).toBe(302)
      expect(start.headers.location).toMatch(/^\/auth\/login\?returnTo=/)
      const signedIn = await externalSignIn(start.headers.location as string)
      expect(signedIn.returnTo).toMatch(/^\/mcp\/oauth\/complete\?req=/)
      await approve(signedIn.returnTo, { ...cookiesOf(start), ...signedIn.cookies })
    } finally {
      await admin`DELETE FROM tenant_oidc WHERE id = ${id}`
      await setLocal(true)
    }
  }, 120_000)

  it('password and a provider: the person chooses, and either way reaches consent', async () => {
    const id = await addOidc()
    try {
      const first = await authorize()
      const viaPassword = await passwordSignIn(onSignInScreen(first))
      await approve(viaPassword.returnTo, { ...cookiesOf(first), ...viaPassword.cookies })

      const second = await authorize()
      const returnTo = onSignInScreen(second)
      const viaIdp = await externalSignIn(`/auth/login?connection=${id}&returnTo=${encodeURIComponent(returnTo)}`)
      expect(viaIdp.returnTo).toBe(returnTo)
      await approve(viaIdp.returnTo, { ...cookiesOf(second), ...viaIdp.cookies })
    } finally {
      await admin`DELETE FROM tenant_oidc WHERE id = ${id}`
    }
  }, 120_000)

  it('SAML only: the sign-in screen, which has the SAML button', async () => {
    await setLocal(false)
    await admin`INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
      VALUES (${randomUUID()}, ${TENANT}, 'idp', 'https://idp.example.test/sso', 'x', 'sp', ${`http://${HOST}/auth/saml/acs`}, true)`
    try {
      onSignInScreen(await authorize())
    } finally {
      await admin`DELETE FROM tenant_saml WHERE tenant_id = ${TENANT}`
      await setLocal(true)
    }
  }, 60_000)

  it('the consent address without a session leads to sign-in and back', async () => {
    const res = await app.inject({ method: 'GET', url: '/mcp/oauth/complete?req=abc&x=1', headers: { host: HOST } })
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe(`/login?returnTo=${encodeURIComponent('/mcp/oauth/complete?req=abc')}`)
  }, 60_000)

  it('a consent answer without a session is still refused', async () => {
    const res = await app.inject({
      method: 'POST', url: '/mcp/oauth/consent',
      headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'req=abc&nonce=x&decision=approve',
    })
    expect(res.statusCode).toBe(401)
  }, 60_000)

  it('an unknown workspace answers 404 at both steps', async () => {
    expect((await authorize({}, 'tnosuchworkspace.localhost')).statusCode).toBe(404)
    const res = await app.inject({ method: 'GET', url: '/mcp/oauth/complete?req=abc', headers: { host: 'tnosuchworkspace.localhost' } })
    expect(res.statusCode).toBe(404)
  }, 60_000)
})
