// An emailed invite accepted at an IdP needs `email_verified` to be exactly true (OIDC Core makes the
// claim optional), unless the connection's "trust email" opt-in supplies a missing one.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createInvite, acceptInvite } from '../auth/invites.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const CLIENT_ID = 'wikistead-emailverified'

let app: FastifyInstance
let issuer: TestIssuer
let pt: PrivateTenant
let db: TenantDb
let connId = ''

const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const seatTenant = () => ({ id: pt.id, plan: 'business', seatQuantity: null })
const addr = (n: string) => `emailverified-${n}-${STAMP}@e2e.test`
const issue = (email: string | null, extra: { operatorOverride?: boolean } = {}) =>
  createInvite(db, { tenantId: pt.id, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null, ...extra })
const inviteStatus = async (id: string) => (await admin<{ status: string }[]>`SELECT status FROM invites WHERE id = ${id}`)[0]?.status
const membersWith = async (email: string) => (await admin`SELECT 1 FROM members WHERE tenant_id = ${pt.id} AND lower(email) = ${email}`).length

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
const setTrustEmail = (on: boolean) => admin`UPDATE tenant_oidc SET trust_email = ${on} WHERE id = ${connId}`

beforeAll(async () => {
  delete process.env.LOGIN_METHODS
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  pt = await privateTenant(admin, 'temailverified')
  connId = randomUUID()
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${pt.id}`
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${pt.id}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${pt.H.host}/auth/callback`}, true, 0, false, 'Company SSO')`
  db = await acquireTenantDb(asTenant(pt))
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await db.release()
  await pt.dispose()
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('IdP invites require email_verified to be exactly true', () => {
  it('an absent email_verified claim is refused and the invite stays pending', async () => {
    await setTrustEmail(false)
    const email = addr('absent')
    const { id, token } = await issue(email)
    issuer.setSubject(`emailverified-absent-${STAMP}`, { email, emailVerified: null })
    const res = await acceptThroughIdp(token)
    expect(res.headers.location).toBe('/login?error=invite_email_unverified')
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain(`${SESSION_COOKIE}=`)
    expect(await inviteStatus(id)).toBe('pending')
    expect(await membersWith(email)).toBe(0)
  }, 60_000)

  it('refuses an absent value and accepts true when the function is called directly', async () => {
    const email = addr('direct')
    const { token } = await issue(email)
    await expect(acceptInvite({ db, fga: fgaClient }, seatTenant(), token, { sub: `emailverified-d1-${STAMP}`, email }))
      .rejects.toMatchObject({ statusCode: 403, code: 'invite_email_unverified' })
    expect(await acceptInvite({ db, fga: fgaClient }, seatTenant(), token, { sub: `emailverified-d2-${STAMP}`, email, emailVerified: true })).toBe(true)
  }, 60_000)

  it('seats the user when the real callback carries email_verified true', async () => {
    await setTrustEmail(false)
    const email = addr('verified')
    const { id, token } = await issue(email)
    issuer.setSubject(`emailverified-verified-${STAMP}`, { email, emailVerified: true })
    const res = await acceptThroughIdp(token)
    expect(res.headers.location, res.body).toBe('/')
    expect(await inviteStatus(id)).toBe('accepted')
  }, 60_000)

  it('"trust email" supplies a missing claim but never overrides false', async () => {
    await setTrustEmail(true)
    try {
      const email = addr('trusted')
      const { id, token } = await issue(email)
      issuer.setSubject(`emailverified-trusted-${STAMP}`, { email, emailVerified: null })
      const res = await acceptThroughIdp(token)
      expect(res.headers.location, res.body).toBe('/')
      expect(await inviteStatus(id)).toBe('accepted')

      const email2 = addr('trusted-false')
      const second = await issue(email2)
      issuer.setSubject(`emailverified-trusted-false-${STAMP}`, { email: email2, emailVerified: false })
      const refused = await acceptThroughIdp(second.token)
      expect(refused.headers.location).toBe('/login?error=invite_email_unverified')
      expect(await inviteStatus(second.id)).toBe('pending')
    } finally {
      await setTrustEmail(false)
    }
  }, 60_000)

  it('the trust switch is a connection setting, off by default', async () => {
    const list = await app.inject({ method: 'GET', url: '/admin/connections', headers: pt.AUTH })
    expect(list.statusCode, list.body).toBe(200)
    expect((list.json() as { id: string; trustEmail: boolean }[]).find((c) => c.id === connId)?.trustEmail).toBe(false)
    const patch = await app.inject({ method: 'PATCH', url: `/admin/connections/${connId}`, headers: pt.H, payload: { trustEmail: true } })
    expect(patch.statusCode, patch.body).toBe(204)
    const [row] = await admin<{ trust_email: boolean }[]>`SELECT trust_email FROM tenant_oidc WHERE id = ${connId}`
    expect(row?.trust_email).toBe(true)
    await setTrustEmail(false)
  }, 60_000)

  it('trust email affects invite acceptance only, not domain auto-enrollment', async () => {
    const { withInviteEmailTrust } = await import('../auth/invites.js')
    const { enrollEligible } = await import('../auth/enroll-policy.js')
    const claims = { sub: 's', email: 'a@corp.example', emailVerified: null }
    expect(withInviteEmailTrust(claims, true).emailVerified, 'the invite sees a verified address').toBe(true)
    expect(withInviteEmailTrust(claims, false).emailVerified).toBeNull()
    expect(withInviteEmailTrust({ ...claims, emailVerified: false }, true).emailVerified, 'an explicit false stands').toBe(false)
    expect(withInviteEmailTrust({ ...claims, email: null }, true).emailVerified, 'no address to verify').toBeNull()
    // The callback passes the unmodified claims to establishMemberSession and the domain policy.
    expect(enrollEligible({ policy: 'domain', email: claims.email, emailVerified: claims.emailVerified, groups: [], verifiedDomains: ['corp.example'], allowedGroups: [] })).toBe(false)
    const res = await (async () => {
      await setTrustEmail(true)
      try {
        // Domain auto-enrollment for a domain this tenant has verified, the one policy that reads
        // email_verified.
        await admin`INSERT INTO tenant_settings (tenant_id, enroll_policy) VALUES (${pt.id}, 'domain')
                    ON CONFLICT (tenant_id) DO UPDATE SET enroll_policy = 'domain'`
        await admin`INSERT INTO enroll_domains (tenant_id, domain, verification_token, verified_at)
                    VALUES (${pt.id}, 'e2e.test', 'tok', now()) ON CONFLICT DO NOTHING`
        issuer.setSubject(`emailverified-noinvite-${STAMP}`, { email: addr('noinvite'), emailVerified: null })
        const start = await app.inject({ method: 'GET', url: `/auth/login?connection=${connId}&returnTo=%2F`, headers: { host: pt.H.host } })
        const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
        const u = new URL(authRes.headers.get('location')!)
        return await app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: pt.H.host } })
      } finally {
        await setTrustEmail(false)
        await admin`UPDATE tenant_settings SET enroll_policy = 'invite_only' WHERE tenant_id = ${pt.id}`
        await admin`DELETE FROM enroll_domains WHERE tenant_id = ${pt.id}`
      }
    })()
    expect(res.headers.location, 'trusting emails seats nobody without an invite (told as not_member)').toBe('/login?error=not_member')
    expect(await membersWith(addr('noinvite'))).toBe(0)
  }, 60_000)

  it('a link-only invite seats whoever holds it, verified or not', async () => {
    const { id, token } = await issue(null)
    const sub = `emailverified-link-${STAMP}`
    expect(await acceptInvite({ db, fga: fgaClient }, seatTenant(), token, { sub, email: `${sub}@e2e.test` })).toBe(true)
    expect(await inviteStatus(id)).toBe('accepted')
  }, 60_000)
})
