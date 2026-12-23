// Only the platform connection may assert `wacct_` subjects. A tenant's own IdP doing so would list an
// attacker's workspace for the victim in `account_workspaces(sub)`.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { createInvite } from '../auth/invites.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { connectionAdmitsSubject, type LoginConnection } from '../auth/login-methods.js'
import { externalSubViolation } from './helpers/reserved-subs-helper.js'
import { mintConnectedMcpToken } from './helpers/mcp-connection.js'
import { assertPlatformSubjectNamespaceConfig, platformMayAssertAccountSub } from '../auth/platform-subject-namespace.js'
import { startTestIssuer, type TestIssuer } from './helpers/oidc-issuer.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
// The runtime role, with RLS applied.
const runtime = postgres(process.env.DATABASE_URL!)
const STAMP = Date.now().toString(36)
const CLIENT_ID = 'wikistead-acctns'
const ENV_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI', 'PLATFORM_OIDC_SUBJECT_NAMESPACE', 'LOGIN_METHODS'] as const

// Seated as a member, so refusals below come from the namespace check.
const ACCT = `wacct_${randomUUID()}`
// A seated ordinary subject.
const PLAIN = `acctns-plain-${STAMP}`
// A seated subject that wears the prefix without the account grammar.
const MALFORMED = `wacct_not-a-uuid-${STAMP}`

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
const seat = async (tenantId: string, sub: string, email: string) => {
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${tenantId}, ${sub}, ${email}, 'member')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET deactivated_at = NULL`
  await writeTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }]).catch(() => {})
}
const sessionCookieOf = (res: { headers: Record<string, unknown> }) => /wks_sess=([^;]+)/.exec(String(res.headers['set-cookie'] ?? ''))?.[1] ?? null

// /auth/login → IdP → /auth/callback. Returns the callback response without following its redirect.
async function signIn(connection: string, sub: string, opts: { email?: string; invite?: string } = {}) {
  issuer.setSubject(sub, { email: opts.email ?? `${STAMP}-${sub.slice(0, 20)}@e2e.test`, name: 'N' })
  const q = new URLSearchParams({ connection, returnTo: '/' })
  if (opts.invite) q.set('invite', opts.invite)
  const start = await app.inject({ method: 'GET', url: `/auth/login?${q}`, headers: { host: pt.H.host } })
  expect(start.statusCode, start.body).toBe(302)
  const authRes = await fetch(start.headers.location as string, { redirect: 'manual' })
  const u = new URL(authRes.headers.get('location')!)
  return app.inject({ method: 'GET', url: u.pathname + u.search, headers: { host: pt.H.host } })
}
const whoAmI = async (sid: string) =>
  (await app.inject({ method: 'GET', url: '/auth/me', headers: { host: pt.H.host, cookie: `${SESSION_COOKIE}=${sid}` } })).json() as { sub?: string }

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
  delete process.env.LOGIN_METHODS
  issuer = await startTestIssuer({ clientId: CLIENT_ID })
  pt = await privateTenant(admin, 'tacctns')
  // A raw-subject tenant connection (subject_prefix NULL) uses the IdP's `sub` verbatim.
  connId = randomUUID()
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${pt.id}`
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort, trust_groups, label)
    VALUES (${connId}, ${pt.id}, ${issuer.url}, ${CLIENT_ID}, NULL, 'openid email profile', ${`http://${pt.H.host}/auth/callback`}, true, 0, false, 'Tenant SSO')`
  // The platform connection uses the same issuer.
  process.env.PLATFORM_OIDC_ISSUER = issuer.url
  process.env.PLATFORM_OIDC_CLIENT_ID = CLIENT_ID
  process.env.PLATFORM_OIDC_REDIRECT_URI = `http://${pt.H.host}/auth/callback`
  for (const sub of [ACCT, PLAIN, MALFORMED]) await seat(pt.id, sub, `${sub.slice(0, 24)}@e2e.test`)
  db = await acquireTenantDb(asTenant(pt))
  app = await buildApp()
  await app.ready()
}, 60_000)

afterEach(() => declare(false))

afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  for (const sub of [ACCT, PLAIN, MALFORMED]) {
    await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
  }
  await db.release()
  await pt.dispose()
  await app.close()
  await issuer.close()
  await admin.end()
  await runtime.end()
  await pool.end()
}, 60_000)

describe('the grammar', () => {
  it('reserves `wacct_` for every external assertion', () => {
    expect(externalSubViolation(ACCT)).toBe('reserved')
    expect(externalSubViolation('wacct_')).toBe('reserved')
    expect(externalSubViolation(MALFORMED)).toBe('reserved')
    for (const ok of [PLAIN, 'WACCT_x' /* the grammar is lowercase */, 'wacctx_1', 'xwacct_1']) expect(externalSubViolation(ok), ok).toBeNull()
  })

  it('allows the platform only with the namespace set and a full account subject', () => {
    expect(platformMayAssertAccountSub(ACCT, {}), 'unset').toBe(false)
    expect(platformMayAssertAccountSub(ACCT, { PLATFORM_OIDC_SUBJECT_NAMESPACE: '' }), 'empty').toBe(false)
    expect(platformMayAssertAccountSub(ACCT, { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct' }), 'a typo fails closed').toBe(false)
    expect(platformMayAssertAccountSub(ACCT, { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' })).toBe(true)
    expect(platformMayAssertAccountSub(MALFORMED, { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' }), 'prefix without a uuid').toBe(false)
    expect(platformMayAssertAccountSub(ACCT.toUpperCase(), { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' })).toBe(false)
    expect(platformMayAssertAccountSub(PLAIN, { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' }), 'not an account subject at all').toBe(false)
  })

  it('refuses an unknown namespace value at boot', () => {
    for (const env of [{}, { PLATFORM_OIDC_SUBJECT_NAMESPACE: '' }, { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' }]) {
      expect(() => assertPlatformSubjectNamespaceConfig(env)).not.toThrow()
    }
    expect(() => assertPlatformSubjectNamespaceConfig({ PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct' })).toThrow(/PLATFORM_OIDC_SUBJECT_NAMESPACE/)
  })

  it('admits an account subject only through the declared platform connection', () => {
    const platform: LoginConnection = { id: 'platform', kind: 'platform', label: null, brand: null, trustGroups: true, trustEmail: false, subjectPrefix: null }
    const legacy: LoginConnection = { id: connId, kind: 'oidc', label: null, brand: null, trustGroups: false, trustEmail: false, subjectPrefix: null }
    const declared = { PLATFORM_OIDC_SUBJECT_NAMESPACE: 'wacct_' }
    expect(connectionAdmitsSubject(platform, ACCT, declared)).toBe(true)
    expect(connectionAdmitsSubject(platform, ACCT, {}), 'unset: not admitted').toBe(false)
    expect(connectionAdmitsSubject(legacy, ACCT, declared), 'a tenant connection never admits it').toBe(false)
    expect(connectionAdmitsSubject(platform, MALFORMED, declared)).toBe(false)
    // unchanged for everyone else
    expect(connectionAdmitsSubject(legacy, PLAIN, declared)).toBe(true)
    expect(connectionAdmitsSubject(platform, PLAIN, {})).toBe(true)
    expect(connectionAdmitsSubject(platform, `wlocal_${STAMP}`, declared)).toBe(false)
  })
})

describe('tenant OIDC refuses `wacct_` (namespace declared, subject seated)', () => {
  it('signs in a seated ordinary member', async () => {
    declare(true)
    const res = await signIn(connId, PLAIN)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/')
    const sid = sessionCookieOf(res)
    expect(sid, 'a session').toBeTruthy()
    expect((await whoAmI(sid!)).sub).toBe(PLAIN)
  }, 60_000)

  it('refuses a tenant IdP asserting `wacct_<uuid>`', async () => {
    declare(true)
    const res = await signIn(connId, ACCT)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location, 'generic refusal').toBe('/login?error=access')
    expect(sessionCookieOf(res), 'no session').toBeNull()
  }, 60_000)

  it('refuses a `wacct_` invite acceptance from a tenant IdP', async () => {
    declare(true)
    const planted = `wacct_${randomUUID()}`
    const email = `acctns-inv-tenant-${STAMP}@e2e.test`
    const { token } = await createInvite(db, { tenantId: pt.id, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null })
    const res = await signIn(connId, planted, { email, invite: token })
    expect(res.headers.location).toBe('/login?error=access')
    expect(sessionCookieOf(res)).toBeNull()
    expect((await admin`SELECT 1 FROM members WHERE tenant_id = ${pt.id} AND sub = ${planted}`).length, 'no member row').toBe(0)
    expect((await admin<{ status: string }[]>`SELECT status FROM invites WHERE tenant_id = ${pt.id} AND email = ${email}`)[0]?.status).toBe('pending')
  }, 60_000)
})

describe('the platform connection carries `wacct_` only when declared', () => {
  it('signs in a seated account subject when declared', async () => {
    declare(true)
    const res = await signIn('platform', ACCT)
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toBe('/')
    const sid = sessionCookieOf(res)
    expect(sid, 'a session').toBeTruthy()
    expect((await whoAmI(sid!)).sub).toBe(ACCT)
  }, 60_000)

  it('accepts an invite for a new account subject when declared', async () => {
    declare(true)
    const joiner = `wacct_${randomUUID()}`
    const email = `acctns-inv-platform-${STAMP}@e2e.test`
    const { token } = await createInvite(db, { tenantId: pt.id, plan: 'business', invitedBy: 'dev-user', email, role: 'member', seatQuantity: null })
    try {
      const res = await signIn('platform', joiner, { email, invite: token })
      expect(res.headers.location).toBe('/')
      expect(sessionCookieOf(res)).toBeTruthy()
      expect((await admin`SELECT 1 FROM members WHERE tenant_id = ${pt.id} AND sub = ${joiner}`).length, 'seated').toBe(1)
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${joiner}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
    }
  }, 60_000)

  it('refuses a seated account subject when unset', async () => {
    declare(false)
    const res = await signIn('platform', ACCT)
    expect(res.headers.location).toBe('/login?error=access')
    expect(sessionCookieOf(res)).toBeNull()
  }, 60_000)

  it('refuses a prefix-only subject when declared', async () => {
    declare(true)
    const res = await signIn('platform', MALFORMED)
    expect(res.headers.location).toBe('/login?error=access')
    expect(sessionCookieOf(res)).toBeNull()
  }, 60_000)

  it('signs in an ordinary member when unset', async () => {
    declare(false)
    const res = await signIn('platform', PLAIN)
    expect(res.headers.location).toBe('/')
    expect(sessionCookieOf(res)).toBeTruthy()
  }, 60_000)
})

describe('the MCP entry admits `wacct_` only where the namespace is declared', () => {
  const callMcp = async (sub: string) => {
    const token = await mintConnectedMcpToken(admin, { tenantId: pt.id, sub, scopes: ['read'] })
    return app.inject({
      method: 'POST', url: '/mcp',
      headers: { host: pt.H.host, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
  }

  it('lets a seated account member list tools when declared', async () => {
    declare(true)
    const res = await callMcp(ACCT)
    expect(res.statusCode, res.body).toBe(200)
  }, 60_000)

  it('returns 401 for a seated account member when unset', async () => {
    declare(false)
    const res = await callMcp(ACCT)
    expect(res.statusCode, res.body).toBe(401)
  }, 60_000)

  it('returns 401 for a prefix-only subject when declared', async () => {
    declare(true)
    expect((await callMcp(MALFORMED)).statusCode).toBe(401)
  }, 60_000)

  it('lets an ordinary member list tools when unset', async () => {
    declare(false)
    const res = await callMcp(PLAIN)
    expect(res.statusCode, res.body).toBe(200)
  }, 60_000)
})

describe('account_workspaces(sub)', () => {
  let second: PrivateTenant
  let third: PrivateTenant
  beforeAll(async () => {
    second = await privateTenant(admin, 'tacctnsb')
    third = await privateTenant(admin, 'tacctnsc')
    await seat(second.id, ACCT, 'acct@tacctnsb.test')
    await seat(third.id, ACCT, 'acct@tacctnsc.test')
    await admin`UPDATE members SET deactivated_at = now() WHERE tenant_id = ${third.id} AND sub = ${ACCT}`
    await admin`INSERT INTO tenant_settings (tenant_id, display_name) VALUES (${second.id}, 'Second Co')
                ON CONFLICT (tenant_id) DO UPDATE SET display_name = 'Second Co'`
  }, 60_000)
  afterAll(async () => {
    for (const t of [second, third]) {
      await deleteTuples(fgaClient, [{ user: `user:${ACCT}`, relation: 'member', object: `tenant:${t.id}` }]).catch(() => {})
      await t.dispose()
    }
  }, 60_000)

  it('lists every live workspace of an account subject', async () => {
    const rows = await runtime<{ tenant_id: string; slug: string; name: string | null }[]>`SELECT * FROM account_workspaces(${ACCT})`
    expect(rows).toEqual([
      { tenant_id: pt.id, slug: pt.slug, name: null },
      { tenant_id: second.id, slug: second.slug, name: 'Second Co' },
    ])
  })

  it('sees no cross-tenant member rows without the function', async () => {
    const rows = await runtime`SELECT tenant_id FROM members WHERE sub = ${ACCT}`
    expect(rows.length, 'RLS blocks direct reads').toBe(0)
  })

  it('refuses anything that is not an account subject', async () => {
    for (const bad of [PLAIN, MALFORMED, `wlocal_${STAMP}`, 'dev-user', '', ACCT.toUpperCase(), ` ${ACCT}`]) {
      await expect(runtime`SELECT * FROM account_workspaces(${bad})`, JSON.stringify(bad)).rejects.toMatchObject({ message: 'account_workspaces: not an account subject' })
    }
    await expect(runtime`SELECT * FROM account_workspaces(NULL)`).rejects.toMatchObject({ message: 'account_workspaces: not an account subject' })
  })

  it('has an index for the lookup by sub', async () => {
    const [idx] = await admin<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'members_sub_idx'`
    expect(idx?.indexdef).toMatch(/ON public\.members USING btree \(sub\)/)
  })
})
