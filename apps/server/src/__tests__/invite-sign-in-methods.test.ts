// An invite fixes an address and role, and the invitee picks a sign-in method. Covers /auth/invite-doors,
// the address match through the real IdP callback, and refusal when no method could accept it.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createInvite, acceptInvite } from '../auth/invites.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { resetSamlEntitlement } from '../auth/saml-entitlement.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const CLIENT_ID = 'wikistead-doors'
const PLATFORM_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI', 'LOGIN_METHODS'] as const

let app: FastifyInstance
let issuer: TestIssuer
let pt: PrivateTenant
let other: PrivateTenant
let db: TenantDb
let connId = ''
const savedEnv: Partial<Record<(typeof PLATFORM_KEYS)[number], string | undefined>> = {}

const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const seatTenant = () => ({ id: pt.id, plan: 'business', seatQuantity: null })
const addr = (n: string) => `invdoors-${n}-${STAMP}@e2e.test`
const issue = (email: string | null, extra: { operatorOverride?: boolean; kind?: 'local' | 'oidc' } = {}) =>
  createInvite(db, { tenantId: pt.id, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null, ...extra })
const doorsOf = (token: string, host = pt.H.host) =>
  app.inject({ method: 'GET', url: `/auth/invite-doors?token=${encodeURIComponent(token)}`, headers: { host } })

const prefs = (p: { local?: boolean; sso?: boolean; platformOff?: boolean }) =>
  admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled, sso_required, platform_login_disabled)
        VALUES (${pt.id}, ${p.local ?? true}, ${p.sso ?? false}, ${p.platformOff ?? false})
        ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = EXCLUDED.local_login_enabled,
          sso_required = EXCLUDED.sso_required, platform_login_disabled = EXCLUDED.platform_login_disabled`
const setOidc = (enabled: boolean) => admin`UPDATE tenant_oidc SET enabled = ${enabled} WHERE id = ${connId}`
const setPlatform = (on: boolean) => {
  if (on) {
    process.env.PLATFORM_OIDC_ISSUER = 'https://platform.example'
    process.env.PLATFORM_OIDC_CLIENT_ID = 'wikistead'
    process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${pt.H.host}/auth/callback`
  } else {
    delete process.env.PLATFORM_OIDC_ISSUER
  }
}

// Runs /auth/login, the IdP and /auth/callback, returning the callback response.
async function acceptThroughIdp(token: string) {
  const start = await app.inject({
    method: 'GET',
    url: `/auth/login?invite=${encodeURIComponent(token)}&connection=${connId}&returnTo=${encodeURIComponent('/')}`,
    headers: { host: pt.H.host },
  })
  expect(start.statusCode, start.body).toBe(302)
  const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: pt.H.host } })
}
const inviteStatus = async (email: string) =>
  (await admin<{ status: string }[]>`SELECT status FROM invites WHERE tenant_id = ${pt.id} AND email = ${email}`)[0]?.status

beforeAll(async () => {
  for (const k of PLATFORM_KEYS) savedEnv[k] = process.env[k]
  delete process.env.LOGIN_METHODS
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  pt = await privateTenant(admin, 'tdoors')
  other = await privateTenant(admin, 'tdoorsb')
  connId = randomUUID()
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${pt.id}`
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${pt.id}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${pt.H.host}/auth/callback`}, true, 0, false, 'Company SSO')`
  db = await acquireTenantDb(asTenant(pt))
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  for (const k of PLATFORM_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  await db.release()
  await pt.dispose()
  await other.dispose()
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('GET /auth/invite-doors', () => {
  it('offers both passwords and the tenant\'s SSO, naming the invited address', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    const email = addr('both')
    const { token } = await issue(email)
    const res = await doorsOf(token)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { email: string; password: boolean; connections: { id: string; kind: string; label: string | null }[] }
    expect(body.email).toBe(email)
    expect(body.password).toBe(true)
    expect(body.connections).toEqual([{ id: connId, kind: 'oidc', label: 'Company SSO', brand: null }])
  }, 60_000)

  it('follows current settings, not the kind set at issue', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    const { token } = await issue(addr('switch'), { kind: 'local' })
    await prefs({ local: false })
    const body = (await doorsOf(token)).json() as { password: boolean; connections: { kind: string }[] }
    expect(body.password, 'passwords switched off after issue').toBe(false)
    expect(body.connections.map((c) => c.kind)).toEqual(['oidc'])
    await prefs({ local: true })
  }, 60_000)

  it('a link-only invite never offers a password', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    const { token } = await issue(null)
    const body = (await doorsOf(token)).json() as { email: string | null; password: boolean; connections: unknown[] }
    expect(body.email).toBeNull()
    expect(body.password).toBe(false)
    expect(body.connections.length).toBe(1)
  }, 60_000)

  it('SSO enforcement leaves only the tenant\'s own SSO', async () => {
    await prefs({ local: true, sso: true }); await setOidc(true); setPlatform(true)
    const { token } = await issue(addr('stance'))
    const body = (await doorsOf(token)).json() as { password: boolean; connections: { kind: string }[] }
    expect(body.password).toBe(false)
    expect(body.connections.map((c) => c.kind), 'only the tenant\'s SSO').toEqual(['oidc'])
    await prefs({ local: true, sso: false }); setPlatform(false)
  }, 60_000)

  it('an operator invite keeps passwords under SSO enforcement, within LOGIN_METHODS', async () => {
    await prefs({ local: true, sso: true }); await setOidc(true); setPlatform(false)
    const { token } = await issue(addr('operator'), { kind: 'local', operatorOverride: true })
    expect(((await doorsOf(token)).json() as { password: boolean }).password, 'operator exemption').toBe(true)
    process.env.LOGIN_METHODS = 'tenant-oidc'
    try {
      expect(((await doorsOf(token)).json() as { password: boolean }).password, 'LOGIN_METHODS still applies').toBe(false)
    } finally {
      delete process.env.LOGIN_METHODS
      await prefs({ local: true, sso: false })
    }
  }, 60_000)

  it('platform login is offered only while the tenant leaves it on', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(true)
    const { token } = await issue(addr('platform'))
    expect(((await doorsOf(token)).json() as { connections: { kind: string }[] }).connections.map((c) => c.kind)).toEqual(['oidc', 'platform'])
    await prefs({ local: true, platformOff: true })
    expect(((await doorsOf(token)).json() as { connections: { kind: string }[] }).connections.map((c) => c.kind)).toEqual(['oidc'])
    await prefs({ local: true }); setPlatform(false)
  }, 60_000)

  // With no SAML entitlement predicate registered (cleared first), SAML is never offered, even with an
  // enabled row.
  it('never offers SAML without a registered entitlement predicate, even with an enabled row', async () => {
    resetSamlEntitlement()
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    await admin`DELETE FROM tenant_saml WHERE tenant_id = ${pt.id}`
    await admin`INSERT INTO tenant_saml (id, tenant_id, idp_entity_id, sso_url, idp_cert_enc, sp_entity_id, acs_url, enabled)
      VALUES (gen_random_uuid()::text, ${pt.id}, 'https://idp.example', 'https://idp.example/sso', 'enc', 'https://sp.example', 'https://sp.example/acs', true)`
    try {
      const { token } = await issue(addr('saml'))
      const kinds = ((await doorsOf(token)).json() as { connections: { kind: string }[] }).connections.map((c) => c.kind)
      expect(kinds).not.toContain('saml')
    } finally {
      await admin`DELETE FROM tenant_saml WHERE tenant_id = ${pt.id}`
    }
  }, 60_000)

  it('dead tokens and another tenant\'s token all get 404', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    const live = await issue(addr('dead-cross'))
    const cross = await doorsOf(live.token, other.H.host)
    expect(cross.statusCode, 'token is tenant-bound').toBe(404)
    for (const bad of ['inv_nothing', '']) expect((await doorsOf(bad)).statusCode, bad || '(empty)').toBe(404)
    await admin`UPDATE invites SET status = 'revoked' WHERE id = ${live.id}`
    expect((await doorsOf(live.token)).statusCode, 'revoked').toBe(404)
  }, 60_000)
})

describe('an emailed invite seats only the identity that holds the address', () => {
  it('a different account is refused at the callback and the invite stays usable', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    const email = addr('callback')
    const { token } = await issue(email)
    const wrong = `invdoors-wrong-${STAMP}`
    issuer.setSubject(wrong, { email: `someone-else-${STAMP}@e2e.test` })
    const res = await acceptThroughIdp(token)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/login?error=invite_email_mismatch')
    expect(String(res.headers['set-cookie'] ?? ''), 'no session').not.toContain(`${SESSION_COOKIE}=`)
    expect(await inviteStatus(email), 'invite status rolled back').toBe('pending')
    expect((await admin`SELECT 1 FROM members WHERE tenant_id = ${pt.id} AND email = ${`someone-else-${STAMP}@e2e.test`}`).length).toBe(0)

    // The address match is case-insensitive.
    issuer.setSubject(`invdoors-right-${STAMP}`, { email: email.toUpperCase() })
    const ok = await acceptThroughIdp(token)
    expect(ok.headers.location, 'accepted → returnTo').toBe('/')
    expect(String(ok.headers['set-cookie'] ?? '')).toContain(`${SESSION_COOKIE}=`)
    expect(await inviteStatus(email)).toBe('accepted')
  }, 60_000)

  it('a password invite can be accepted at the IdP', async () => {
    await prefs({ local: true }); await setOidc(true); setPlatform(false)
    const email = addr('local-at-idp')
    const { token } = await issue(email, { kind: 'local' })
    issuer.setSubject(`invdoors-localidp-${STAMP}`, { email })
    const ok = await acceptThroughIdp(token)
    expect(ok.headers.location, ok.body).toBe('/')
    expect(await inviteStatus(email)).toBe('accepted')
  }, 60_000)

  it('an unverified IdP address is refused', async () => {
    const email = addr('unverified')
    const { token } = await issue(email)
    await expect(acceptInvite({ db, fga: fgaClient }, seatTenant(), token, { sub: `invdoors-unv-${STAMP}`, email, emailVerified: false }))
      .rejects.toMatchObject({ statusCode: 403, code: 'invite_email_unverified' })
    expect(await inviteStatus(email)).toBe('pending')
  }, 60_000)

  it('an identity with no address at all cannot take an emailed invite', async () => {
    const email = addr('no-claim')
    const { token } = await issue(email)
    await expect(acceptInvite({ db, fga: fgaClient }, seatTenant(), token, { sub: `invdoors-noclaim-${STAMP}` }))
      .rejects.toMatchObject({ code: 'invite_email_mismatch' })
    expect(await inviteStatus(email)).toBe('pending')
  }, 60_000)

  it('a link-only invite seats whoever holds the link', async () => {
    const { token, id } = await issue(null)
    const sub = `invdoors-link-${STAMP}`
    expect(await acceptInvite({ db, fga: fgaClient }, seatTenant(), token, { sub, email: `${sub}@e2e.test` })).toBe(true)
    const [row] = await admin<{ status: string }[]>`SELECT status FROM invites WHERE id = ${id}`
    expect(row?.status).toBe('accepted')
  }, 60_000)
})

describe('POST /members/invites with no usable sign-in method', () => {
  it('returns 400 no_way_in and writes nothing', async () => {
    await prefs({ local: false }); await setOidc(false); setPlatform(false)
    try {
      const email = addr('no-door')
      const res = await app.inject({ method: 'POST', url: '/members/invites', headers: pt.H, payload: { email, role: 'member' } })
      expect(res.statusCode, res.body).toBe(400)
      expect((res.json() as { code: string }).code).toBe('no_way_in')
      expect((await admin`SELECT 1 FROM invites WHERE tenant_id = ${pt.id} AND email = ${email}`).length).toBe(0)
    } finally {
      await prefs({ local: true }); await setOidc(true)
    }
  }, 60_000)

  it('passwords alone allow an emailed invite', async () => {
    await prefs({ local: true }); await setOidc(false); setPlatform(false)
    try {
      const res = await app.inject({ method: 'POST', url: '/members/invites', headers: pt.H, payload: { email: addr('pw-only'), role: 'member' } })
      expect(res.statusCode, res.body).toBe(201)
      // A link-only invite needs no password, so it fails as a missing address. It never reports no_way_in.
      const before = (await admin`SELECT 1 FROM invites WHERE tenant_id = ${pt.id}`).length
      const link = await app.inject({ method: 'POST', url: '/members/invites', headers: pt.H, payload: { role: 'member' } })
      expect(link.statusCode, link.body).toBe(400)
      expect((link.json() as { code: string }).code).toBe('invite_email_required')
      expect((await admin`SELECT 1 FROM invites WHERE tenant_id = ${pt.id}`).length).toBe(before)
    } finally {
      await setOidc(true)
    }
  }, 60_000)
})
