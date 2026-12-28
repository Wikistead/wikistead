// Runs the /auth/login -> IdP -> /auth/callback round trip against a test issuer (helpers/oidc-issuer.ts)
// with `amr` / `auth_time` set per case. `amr` from any other issuer is ignored.
import { storedSession } from './helpers/stored-sessions.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { onDomainEvent, type DomainEvent } from '@wikistead/events'
import { createInvite } from '../auth/invites.js'
import { SESSION_COOKIE, destroyUnsatisfiedSessions, type SessionData } from '../auth/session.js'
import { accountAmrMeets, accountDoorFor, factorVerdict } from '../auth/factor-policy.js'
import { ACCOUNT_ACR_MFA, reauthAuthTimeAcceptable } from '../auth/account-issuer-proof.js'
import { reauthenticated } from '../routes/second-factor.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const CLIENT_ID = 'wikistead-amr'
const ENV_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI', 'PLATFORM_OIDC_SUBJECT_NAMESPACE', 'LOGIN_METHODS'] as const
const TOTP_AMR = ['pwd', 'otp', 'mfa']
const PASSKEY_AMR = ['pwd', 'swk', 'mfa']

const ACCT = `wacct_${randomUUID()}`
const PLAIN = `p1730-plain-${STAMP}`

let app: FastifyInstance
let issuer: TestIssuer
let pt: PrivateTenant
let db: TenantDb
let connId = ''
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

const asTenant = (t: PrivateTenant): Tenant => ({ id: t.id, slug: t.slug, plan: 'business', isolation: 'logical' }) as Tenant
const declare = (on: boolean) => {
  if (on) process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
  else delete process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE
}
const stance = async (kinds: 'off' | 'any' | 'totp' | 'passkey') => {
  await admin`INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds) VALUES (${pt.id}, ${kinds !== 'off'}, ${kinds})
              ON CONFLICT (tenant_id) DO UPDATE SET second_factor_required = EXCLUDED.second_factor_required, second_factor_kinds = EXCLUDED.second_factor_kinds`
}
const seat = async (sub: string, email: string) => {
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${sub}, ${email}, 'member')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET deactivated_at = NULL`
  await writeTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
}
const sessionCookieOf = (res: { headers: Record<string, unknown> }) => /wks_sess=([^;]+)/.exec(String(res.headers['set-cookie'] ?? ''))?.[1] ?? null
const sessionData = async (sid: string) => (await storedSession(sid))!.data as unknown as SessionData
const nowS = () => Math.floor(Date.now() / 1000)

type Claims = Record<string, unknown> | ((authorize: URLSearchParams) => Record<string, unknown>)

/** Ride one /authorize -> /auth/callback leg (a cookie, when the leg belongs to a signed-in session). */
async function leg(authorizeUrl: string, cookie?: string) {
  const authRes = await fetch(authorizeUrl, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: pt.H.host, ...(cookie ? { cookie } : {}) } })
}

/** /auth/login?connection=… -> IdP -> /auth/callback. Returns every callback response (a step-up adds a second). */
async function signIn(connection: string, sub: string, claims: Claims, opts: { email?: string; invite?: string } = {}) {
  issuer.setSubject(sub, { email: opts.email ?? `${STAMP}-${sub.slice(0, 20)}@e2e.test`, name: 'N', claims })
  const q = new URLSearchParams({ connection, returnTo: '/' })
  if (opts.invite) q.set('invite', opts.invite)
  const start = await app.inject({ method: 'GET', url: `/auth/login?${q}`, headers: { host: pt.H.host } })
  expect(start.statusCode, start.body).toBe(302)
  const first = await leg(start.headers.location as string)
  const loc = String(first.headers.location ?? '')
  const second = loc.startsWith(issuer.url) ? await leg(loc) : null
  return { first, second, last: second ?? first }
}

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  delete process.env.LOGIN_METHODS
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  pt = await privateTenant(admin, 'tissueramr')
  connId = randomUUID()
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${pt.id}`
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${pt.id}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${pt.H.host}/auth/callback`}, true, 0, false, 'Tenant SSO')`
  process.env.PLATFORM_OIDC_ISSUER = issuer.url
  process.env.PLATFORM_OIDC_CLIENT_ID = CLIENT_ID
  process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${pt.H.host}/auth/callback`
  await seat(ACCT, `acctamr-${STAMP}@e2e.test`)
  await seat(PLAIN, `plainamr-${STAMP}@e2e.test`)
  db = await acquireTenantDb(asTenant(pt))
  app = await buildApp()
  await app.ready()
}, 60_000)

afterEach(async () => {
  declare(false)
  await stance('off')
})

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  for (const sub of [ACCT, PLAIN]) {
    await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
  }
  await db.release()
  await pt.dispose()
  await app.close()
  await issuer.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('the verdicts, as a table', () => {
  it('amr meets a stance only with `mfa`, and a kind-specific stance only with that kind', () => {
    for (const s of ['any', 'totp', 'passkey'] as const) {
      expect(accountAmrMeets(s, ['pwd']), `${s}: password only`).toBe(false)
      expect(accountAmrMeets(s, []), `${s}: social only`).toBe(false)
      expect(accountAmrMeets(s, ['otp']), `${s}: a kind without mfa is one factor`).toBe(false)
      expect(accountAmrMeets(s, null), `${s}: absent`).toBe(false)
    }
    expect(accountAmrMeets('off', [])).toBe(true)
    expect(accountAmrMeets('any', TOTP_AMR)).toBe(true)
    expect(accountAmrMeets('any', PASSKEY_AMR)).toBe(true)
    expect(accountAmrMeets('any', ['pwd', 'mfa']), 'a recovery code meets `any`').toBe(true)
    expect(accountAmrMeets('totp', TOTP_AMR)).toBe(true)
    expect(accountAmrMeets('totp', PASSKEY_AMR)).toBe(false)
    expect(accountAmrMeets('passkey', PASSKEY_AMR)).toBe(true)
    expect(accountAmrMeets('passkey', ['pwd', 'hwk', 'mfa'])).toBe(true)
    expect(accountAmrMeets('passkey', TOTP_AMR)).toBe(false)
    expect(accountAmrMeets('passkey', ['pwd', 'mfa']), 'a recovery code does not meet a kind-specific stance').toBe(false)
    expect(accountDoorFor(TOTP_AMR)).toBe('account+factor')
    expect(accountDoorFor(['pwd', 'otp'])).toBe('account')
    expect(factorVerdict({ policyOn: true, door: 'account' })).toBe('require-factor')
    expect(factorVerdict({ policyOn: true, door: 'account+factor' })).toBe('admit')
  })

  it('auth_time counts only from after the start (30 s of skew), and not from the future', () => {
    const b = { sub: 's', sidHash: 'h', startedAt: 1_000_000 }
    expect(reauthAuthTimeAcceptable(1_000_000, b, 1_000_010)).toBe(true)
    expect(reauthAuthTimeAcceptable(999_975, b, 1_000_010), 'inside the skew').toBe(true)
    expect(reauthAuthTimeAcceptable(999_960, b, 1_000_010), 'before the request').toBe(false)
    expect(reauthAuthTimeAcceptable(null, b, 1_000_010)).toBe(false)
    expect(reauthAuthTimeAcceptable(1_000_100, b, 1_000_010), 'from the future').toBe(false)
  })
})

describe('a workspace that requires a second factor, and an account-issuer member', () => {
  it('refused without a second factor in amr, after one step-up and with no session', async () => {
    declare(true)
    await stance('any')
    const before = issuer.authorizeRequests.length
    const { first, second } = await signIn('platform', ACCT, { amr: ['pwd'], auth_time: nowS() })
    expect(sessionCookieOf(first), 'no session on the first callback').toBeNull()
    const stepUp = new URL(String(first.headers.location))
    expect(stepUp.origin + stepUp.pathname).toBe(`${issuer.url}/authorize`)
    const asked = issuer.authorizeRequests[before + 1]!
    expect(asked.get('prompt')).toBe('login')
    expect(asked.get('acr_values')).toBe(ACCOUNT_ACR_MFA)
    expect(second!.headers.location).toBe('/login?error=second_factor_required')
    expect(sessionCookieOf(second!), 'no session after the step-up either').toBeNull()
  }, 60_000)

  it('a new account-issuer member without the factor cannot accept, so the invite stays pending', async () => {
    declare(true)
    await stance('any')
    const joiner = `wacct_${randomUUID()}`
    const email = `invamr-${STAMP}@e2e.test`
    const { token } = await createInvite(db, { tenantId: pt.id, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null })
    const { last } = await signIn('platform', joiner, { amr: ['pwd'] }, { email, invite: token })
    expect(last.headers.location).toBe('/login?error=second_factor_required')
    expect(sessionCookieOf(last)).toBeNull()
    expect((await admin`SELECT 1 FROM members WHERE tenant_id = ${pt.id} AND sub = ${joiner}`).length, 'not seated').toBe(0)
    expect((await admin<{ status: string }[]>`SELECT status FROM invites WHERE tenant_id = ${pt.id} AND email = ${email}`)[0]?.status).toBe('pending')
  }, 60_000)

  it('admits TOTP in amr and records the sign-in method and amr on the session', async () => {
    declare(true)
    await stance('any')
    const { first, second } = await signIn('platform', ACCT, { amr: TOTP_AMR })
    expect(second).toBeNull()
    expect(first.headers.location).toBe('/')
    const sid = sessionCookieOf(first)
    expect(sid).toBeTruthy()
    const data = await sessionData(sid!)
    expect(data.door).toBe('account+factor')
    expect(data.amr).toEqual(TOTP_AMR)
  }, 60_000)

  it('the `passkey` stance admits a passkey in amr and refuses TOTP alone', async () => {
    declare(true)
    await stance('passkey')
    const ok = await signIn('platform', ACCT, { amr: PASSKEY_AMR })
    expect(ok.first.headers.location).toBe('/')
    expect(sessionCookieOf(ok.first)).toBeTruthy()
    const no = await signIn('platform', ACCT, { amr: TOTP_AMR })
    expect(no.last.headers.location).toBe('/login?error=second_factor_required')
    expect(sessionCookieOf(no.last)).toBeNull()
  }, 60_000)

  it('admitted after the step-up asks the issuer for the factor', async () => {
    declare(true)
    await stance('any')
    const { first, second } = await signIn('platform', ACCT, (a) => ({ amr: a.get('acr_values') === ACCOUNT_ACR_MFA ? TOTP_AMR : ['pwd'] }))
    expect(sessionCookieOf(first)).toBeNull()
    expect(second!.headers.location).toBe('/')
    expect(sessionCookieOf(second!)).toBeTruthy()
  }, 60_000)

  it('with the policy off, a member without a factor signs in with method `account`', async () => {
    declare(true)
    const { first } = await signIn('platform', ACCT, { amr: ['pwd'] })
    expect(first.headers.location).toBe('/')
    expect((await sessionData(sessionCookieOf(first)!)).door).toBe('account')
  }, 60_000)
})

describe('amr from anywhere else is ignored', () => {
  it("ignores mfa in amr from a tenant's own IdP and records the method as `federated`", async () => {
    declare(true)
    await stance('passkey')
    const { first, second } = await signIn(connId, PLAIN, { amr: ['mfa', 'swk', 'otp'] })
    expect(second, 'never sent to step up').toBeNull()
    expect(first.headers.location).toBe('/')
    const data = await sessionData(sessionCookieOf(first)!)
    expect(data.door).toBe('federated')
    expect(data.amr).toBeUndefined()
  }, 60_000)

  it('ignores amr from a platform connection not declared as the account issuer', async () => {
    declare(false)
    await stance('any')
    const { first, second } = await signIn('platform', PLAIN, { amr: ['pwd'] })
    expect(second).toBeNull()
    expect(first.headers.location).toBe('/')
    const data = await sessionData(sessionCookieOf(first)!)
    expect(data.door).toBe('federated')
    expect(data.amr).toBeUndefined()
  }, 60_000)
})

describe('turning a stance on signs out the account sessions that do not meet it', () => {
  it('ends `account` sessions and any `account+factor` session whose amr fails the new stance', async () => {
    declare(true)
    const plain = await signIn('platform', ACCT, { amr: ['pwd'] })
    const totp = await signIn('platform', ACCT, { amr: TOTP_AMR })
    const passkey = await signIn('platform', ACCT, { amr: PASSKEY_AMR })
    const [a, b, c] = [plain.first, totp.first, passkey.first].map((r) => sessionCookieOf(r)!)
    await destroyUnsatisfiedSessions(pt.id, [ACCT], (amr) => accountAmrMeets('passkey', amr))
    expect(await storedSession(a), 'account').toBeNull()
    expect(await storedSession(b), 'TOTP under passkey').toBeNull()
    expect(await storedSession(c), 'passkey under passkey').not.toBeNull()
  }, 60_000)
})

describe('an account-issuer-only admin can turn the policy on with their own account factor', () => {
  // Someone must be able to satisfy the policy. The acting admin's session counts when it came from the
  // account issuer with a second factor. dev-user, the other admin, has none. PLAIN is a separate admin
  // because a tenant IdP cannot sign in a `wacct_` subject.
  const adminTuples = () => [ACCT, PLAIN].map((sub) => ({ user: `user:${sub}`, relation: 'admin', object: `tenant:${pt.id}` }))
  const cookieHeaders = (sid: string) => ({
    host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json', origin: `http://${pt.H.host}`,
  })
  const patch = (sid: string, kinds: string) =>
    app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: cookieHeaders(sid), payload: { secondFactorKinds: kinds } })
  const view = async (sid: string) =>
    (await app.inject({ method: 'GET', url: '/admin/login-methods', headers: cookieHeaders(sid) })).json() as {
      secondFactorRequired: { canEnable: boolean; stanceRefusals: Record<'any' | 'totp' | 'passkey', string | null> }
    }
  const adminSession = async (connection: string, amr: string[], sub = ACCT) => {
    const sid = sessionCookieOf((await signIn(connection, sub, { amr })).first)
    expect(sid, `${connection} signs ${sub} in`).toBeTruthy()
    return sid!
  }

  beforeAll(async () => { await writeTuples(fgaClient, adminTuples()) })
  afterAll(async () => { await deleteTuples(fgaClient, adminTuples()).catch(() => {}) })

  it('an `account+factor` session (TOTP) can turn `any` on, shown before saving', async () => {
    declare(true)
    const sid = await adminSession('platform', TOTP_AMR)
    const v = await view(sid)
    expect(v.secondFactorRequired.canEnable).toBe(true)
    expect(v.secondFactorRequired.stanceRefusals.any).toBeNull()
    expect(v.secondFactorRequired.stanceRefusals.totp).toBeNull()
    const res = await patch(sid, 'any')
    expect(res.statusCode, res.body).toBe(204)
    expect((await admin<{ k: string }[]>`SELECT second_factor_kinds AS k FROM tenant_login_prefs WHERE tenant_id = ${pt.id}`)[0]?.k).toBe('any')
  }, 60_000)

  it('refused for the same admin signed in with `account` (no mfa in amr)', async () => {
    declare(true)
    const sid = await adminSession('platform', ['pwd'])
    expect((await view(sid)).secondFactorRequired.canEnable).toBe(false)
    const res = await patch(sid, 'any')
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('admin_factor_required')
  }, 60_000)

  it("refused when amr comes from the tenant's own IdP or an undeclared issuer", async () => {
    declare(true)
    const viaTenantIdp = await adminSession(connId, TOTP_AMR, PLAIN)
    expect((await patch(viaTenantIdp, 'any')).statusCode).toBe(409)
    declare(false)
    const undeclared = await adminSession('platform', TOTP_AMR, PLAIN)
    expect((await patch(undeclared, 'any')).statusCode).toBe(409)
  }, 60_000)

  it('`passkey` ignores TOTP and counts one passkey sign-in once', async () => {
    declare(true)
    const totp = await adminSession('platform', TOTP_AMR)
    expect((await view(totp)).secondFactorRequired.stanceRefusals.passkey).not.toBeNull()
    const passkey = await adminSession('platform', PASSKEY_AMR)
    const v = await view(passkey)
    expect(v.secondFactorRequired.stanceRefusals.any).toBeNull()
    expect(v.secondFactorRequired.stanceRefusals.totp, 'a passkey sign-in does not meet `totp`').not.toBeNull()
    expect(v.secondFactorRequired.stanceRefusals.passkey, 'the caller counts once, never as the two keys `passkey` asks for').not.toBeNull()
    expect((await patch(passkey, 'passkey')).statusCode).toBe(409)
  }, 60_000)

  it('refused for a dev-token request, which has no account session', async () => {
    declare(true)
    await adminSession('platform', TOTP_AMR) // exists, but belongs to another request
    const res = await app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: pt.H, payload: JSON.stringify({ secondFactorKinds: 'any' }) })
    expect(res.statusCode).toBe(409)
  }, 60_000)
})

describe('account sign-in methods in sessions and webhooks', () => {
  it('GET /me/sessions and member.signed_in report `account+factor` / `account`', async () => {
    declare(true)
    const events: DomainEvent[] = []
    const off = onDomainEvent((e) => { if (e.type === 'member.signed_in') events.push(e) })
    let withFactor: string
    let without: string
    try {
      withFactor = sessionCookieOf((await signIn('platform', ACCT, { amr: TOTP_AMR })).first)!
      without = sessionCookieOf((await signIn('platform', ACCT, { amr: ['pwd'] })).first)!
    } finally { off() }
    expect(events.map((e) => (e as { door: string }).door)).toEqual(['account+factor', 'account'])
    const list = await app.inject({ method: 'GET', url: '/me/sessions', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${withFactor}`, origin: `http://${pt.H.host}` } })
    expect(list.statusCode, list.body).toBe(200)
    const rows = (list.json() as { sessions: { current: boolean; door: string }[] }).sessions
    expect(rows.find((r) => r.current)?.door).toBe('account+factor')
    expect(rows.map((r) => r.door)).toContain('account')
    expect(rows.map((r) => r.door)).not.toContain('federated')
    void without
  }, 60_000)
})

describe('re-authentication at the account issuer', () => {
  const proofFor = (sid: string) => reauthenticated(app, {
    db, tenant: { id: pt.id }, user: { sub: ACCT }, headers: { host: pt.H.host }, cookies: { [SESSION_COOKIE]: sid },
  }, { issuerReauth: true })

  async function cloudSession(): Promise<string> {
    declare(true)
    const { first } = await signIn('platform', ACCT, { amr: TOTP_AMR, auth_time: nowS() })
    return sessionCookieOf(first)!
  }
  async function reauth(sid: string, claims: Claims, as: string = ACCT) {
    const start = await app.inject({
      method: 'POST', url: '/auth/reauth/start', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json', origin: `http://${pt.H.host}` },
      payload: { returnTo: '/admin/workspace' },
    })
    expect(start.statusCode, start.body).toBe(200)
    issuer.setSubject(as, { email: `acctamr-${STAMP}@e2e.test`, name: 'N', claims })
    return leg(start.json().url, `${SESSION_COOKIE}=${sid}`)
  }

  it('asks the issuer for a fresh login with prompt=login and max_age', async () => {
    const sid = await cloudSession()
    const before = issuer.authorizeRequests.length
    await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() })
    const asked = issuer.authorizeRequests[before]!
    expect(asked.get('prompt')).toBe('login')
    expect(asked.get('max_age')).toBe('300')
  }, 60_000)

  it('a fresh auth_time yields a single-use grant bound to the session', async () => {
    const sid = await cloudSession()
    const other = await cloudSession()
    const back = await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() })
    expect(back.headers.location).toBe('/admin/workspace?reauth=ok')
    expect(await proofFor(other), 'another session of the same member').toBe(false)
    expect(await proofFor(sid)).toBe(true)
    expect(await proofFor(sid), 'used once').toBe(false)
  }, 60_000)

  it('the data export and SSO link routes accept the grant in the body', async () => {
    const headers = (sid: string) => ({ host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json', origin: `http://${pt.H.host}` })
    const sid = await cloudSession()
    const refused = await app.inject({ method: 'POST', url: '/me/data-export', headers: headers(sid), payload: { issuerReauth: true } })
    expect(refused.statusCode, 'no grant yet').toBe(401)
    await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() })
    const exported = await app.inject({ method: 'POST', url: '/me/data-export', headers: headers(sid), payload: { issuerReauth: true } })
    expect(exported.statusCode, exported.body).toBeLessThan(300)
    await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() })
    const link = await app.inject({ method: 'POST', url: `/me/connections/${connId}/link/start`, headers: headers(sid), payload: { issuerReauth: true } })
    expect(link.statusCode, link.body).toBe(200)
    expect(String(link.json().url)).toContain(`${issuer.url}/authorize`)
    const again = await app.inject({ method: 'POST', url: `/me/connections/${connId}/link/start`, headers: headers(sid), payload: { issuerReauth: true } })
    expect(again.statusCode, 'the grant was spent').toBe(401)
  }, 60_000)

  it('refuses an auth_time from before the request and leaves no grant', async () => {
    const sid = await cloudSession()
    const back = await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() - 120 })
    expect(back.headers.location).toBe('/admin/workspace?reauth=failed')
    expect(await proofFor(sid)).toBe(false)
  }, 60_000)

  it('refuses a missing auth_time or one older than max_age', async () => {
    const sid = await cloudSession()
    expect((await reauth(sid, { amr: TOTP_AMR })).headers.location).toBe('/admin/workspace?reauth=failed')
    expect((await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() - 900 })).headers.location).toBe('/admin/workspace?reauth=failed')
    expect(await proofFor(sid)).toBe(false)
  }, 60_000)

  it('refuses when somebody else authenticated at the issuer', async () => {
    const sid = await cloudSession()
    const back = await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() }, `wacct_${randomUUID()}`)
    expect(back.headers.location).toBe('/admin/workspace?reauth=failed')
    expect(await proofFor(sid)).toBe(false)
  }, 60_000)

  it('refuses a callback that arrives in a different session from the one that started it', async () => {
    const sid = await cloudSession()
    const other = await cloudSession()
    const start = await app.inject({
      method: 'POST', url: '/auth/reauth/start', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json', origin: `http://${pt.H.host}` },
      payload: {},
    })
    issuer.setSubject(ACCT, { claims: { amr: TOTP_AMR, auth_time: nowS() } })
    const back = await leg(start.json().url, `${SESSION_COOKIE}=${other}`)
    expect(back.statusCode).toBe(400)
    expect(await proofFor(sid)).toBe(false)
    expect(await proofFor(other)).toBe(false)
  }, 60_000)

  it("a tenant IdP session cannot start it (404) and is not offered it on recovery", async () => {
    declare(true)
    const { first } = await signIn(connId, PLAIN, { amr: TOTP_AMR })
    const sid = sessionCookieOf(first)!
    const start = await app.inject({
      method: 'POST', url: '/auth/reauth/start', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json', origin: `http://${pt.H.host}` },
      payload: {},
    })
    expect(start.statusCode).toBe(404)
    const rc = await app.inject({ method: 'GET', url: '/me/recovery-codes', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}` } })
    expect(rc.json().issuerReauth).toBe(false)
    const mine = await cloudSession()
    const rc2 = await app.inject({ method: 'GET', url: '/me/recovery-codes', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${mine}` } })
    expect(rc2.json().issuerReauth).toBe(true)
  }, 60_000)

  it('`issuerReauth` must be exactly true', async () => {
    const sid = await cloudSession()
    await reauth(sid, { amr: TOTP_AMR, auth_time: nowS() })
    const loose = await reauthenticated(app, {
      db, tenant: { id: pt.id }, user: { sub: ACCT }, headers: {}, cookies: { [SESSION_COOKIE]: sid },
    }, { issuerReauth: 'true' })
    expect(loose).toBe(false)
    expect(await proofFor(sid), 'the grant is still there for the real request').toBe(true)
  }, 60_000)
})
