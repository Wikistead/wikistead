import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { onDomainEvent } from '@wikistead/events'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { sameOriginOk, localSigninNs, localSigninLimits } from '../routes/auth-local.js'
import { signinThrottleKeys } from '../auth/signin-throttle.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
// Uses a private tenant. In the seeded one, `wlocal_` subs left behind by a killed run would stay in
// `tenant_dev` and break the SCIM tests that count reserved-prefix subs.
const SLUG = 'tlocalpw'
const TENANT = `tenant_${SLUG}`
const HOST = `${SLUG}.localhost`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const PASSWORD = 'a-perfectly-fine-passphrase'
const H = { host: HOST, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

let app: FastifyInstance
let db: TenantDb
let pt: PrivateTenant
const subs: string[] = []
const ident = (n: string) => `localpw-${n}-${STAMP}@e2e.test`

async function makeLocalMember(n: string): Promise<{ sub: string; identifier: string }> {
  const sub = `wlocal_localpw-${n}-${STAMP}`
  const identifier = ident(n)
  subs.push(sub)
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub, email: identifier }, 'member', 'invite', 'local'))
  await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               VALUES (${TENANT}, ${sub}, ${identifier}, ${await hashPassword(PASSWORD)})`
  return { sub, identifier }
}
const login = (identifier: string, password: string, headers: Record<string, string> = H, remoteAddress = '127.0.0.1') =>
  app.inject({ method: 'POST', url: '/auth/local/login', headers, payload: { identifier, password }, remoteAddress })
const keysOf = (identifier: string, ip = '127.0.0.1') => signinThrottleKeys(localSigninNs(TENANT), identifier, ip)
// The suite's env may raise the numbers, so the tests read the ones the route reads.
const LIMITS = localSigninLimits()
const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`
// Counters are per (tenant, identifier) and per (tenant, ip), so leftovers would throttle the next test.
async function clearCounters(_identifier?: string): Promise<void> {
  const v = app.valkey
  const ns = localSigninNs(TENANT)
  for (const pattern of [`rl:${ns}:*`, `wait:${ns}:*`, `known:${ns}:*`]) {
    const keys = await v.keys(pattern).catch(() => [] as string[])
    if (keys.length) await v.del(...keys).catch(() => {})
  }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  pt = await privateTenant(adminPool, SLUG, { plan: 'business' })
  db = await acquireTenantDb(asTenant(TENANT))
  await setLocalLogin(true)
}, 120_000)

afterAll(async () => {
  await setLocalLogin(false).catch(() => {})
  for (const s of subs) {
    await adminPool`DELETE FROM local_credentials WHERE member_sub = ${s}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${s}`.catch(() => {})
    // One tuple per call: deleting a missing tuple fails the whole batch.
    await deleteTuplesLazy([{ user: `user:${s}`, relation: 'member', object: `tenant:${TENANT}` }])
  }
  await pt?.dispose()
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

async function deleteTuplesLazy(tuples: { user: string; relation: string; object: string }[]): Promise<void> {
  const { deleteTuples } = await import('@wikistead/authz')
  await deleteTuples(fgaClient, tuples).catch(() => {})
}

describe('one refusal, whatever the reason', () => {
  it('a correct password signs in and sets the session cookie', async () => {
    const { identifier } = await makeLocalMember('happy')
    await clearCounters(identifier)
    const res = await login(identifier, PASSWORD)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.cookies.some((c) => c.name === 'wks_sess'), 'a session cookie was set').toBe(true)
  }, 120_000)

  it('unknown identifier, wrong password and disabled local login look the same', async () => {
    const { identifier } = await makeLocalMember('uniform')
    await clearCounters(identifier)
    const wrong = await login(identifier, 'not-the-password')
    const unknown = await login(`nobody-${STAMP}@e2e.test`, PASSWORD)
    await setLocalLogin(false)
    await clearCounters(identifier)
    const disabled = await login(identifier, PASSWORD)
    await setLocalLogin(true)

    for (const [name, res] of [['wrong password', wrong], ['unknown identifier', unknown], ['local login off', disabled]] as const) {
      expect(res.statusCode, name).toBe(401)
      expect(res.json(), name).toMatchObject({ error: 'invalid credentials' })
      expect(res.cookies.length, `${name} sets no session`).toBe(0)
    }
  }, 120_000)

  it('the failure event names the method and keeps the reason coarse', async () => {
    const { identifier } = await makeLocalMember('event')
    await clearCounters(identifier)
    const seen: { method: string; reason: string }[] = []
    const off = onDomainEvent((e) => { if (e.type === 'auth.failed') seen.push({ method: e.method, reason: e.reason }) })
    try {
      await login(identifier, 'wrong')
      await login(`ghost-${STAMP}@e2e.test`, 'wrong')
    } finally { off() }
    expect(seen.length).toBe(2)
    expect(seen.every((s) => s.method === 'local')).toBe(true)
    // A webhook consumer must not learn which of the two accounts exists.
    expect(new Set(seen.map((s) => s.reason)).size, 'one reason for both causes').toBe(1)
  }, 120_000)

  it('a member whose membership tuple is gone cannot sign in', async () => {
    // Membership is what grants access, whatever the credential says. Only the FGA tuple is removed, since
    // deleting the member row would cascade to the credential and skip the membership check.
    const { sub, identifier } = await makeLocalMember('unseated')
    await clearCounters(identifier)
    const { deleteTuples } = await import('@wikistead/authz')
    await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` }])
    const rows = await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${sub}`
    expect(rows.length, 'the credential row is still there').toBe(1)
    const res = await login(identifier, PASSWORD)
    expect(res.statusCode, 'and the same 401 as any other refusal').toBe(401)
    expect(res.json()).toMatchObject({ error: 'invalid credentials' })
  }, 120_000)

  it('a deactivated member gets the same 401 for a right password as for a wrong one', async () => {
    // A distinct 403 here would confirm the password to anyone with a frozen account's address,
    // and skipping the failure counters would allow unlimited probing.
    const { sub, identifier } = await makeLocalMember('frozen')
    await clearCounters(identifier)
    await adminPool`UPDATE members SET deactivated_at = now(), deactivation_reason = 'downgrade_freeze' WHERE sub = ${sub}`
    try {
      const right = await login(identifier, PASSWORD)
      await clearCounters(identifier)
      const wrong = await login(identifier, 'not-the-password')
      expect(right.statusCode, 'a correct password against a frozen account').toBe(401)
      expect(right.json(), 'byte-identical to a wrong one').toEqual(wrong.json())
      expect(right.cookies.length, 'and no session').toBe(0)
      const n = Number(await app.valkey.get(keysOf(identifier).pair))
      expect(n, 'the refusal was counted like any other').toBeGreaterThan(0)
    } finally {
      await adminPool`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL WHERE sub = ${sub}`
    }
  }, 180_000)

  it('a flooded source is refused with 429 before the KDF runs', async () => {
    // Depends only on the source's own history, and protects the small KDF thread pool.
    const { identifier } = await makeLocalMember('flood')
    await clearCounters(identifier)
    await app.valkey.set(keysOf(identifier).ipWait, String(Date.now() + 60_000), 'EX', 60)
    const started = performance.now()
    const res = await login(identifier, PASSWORD)
    const elapsed = performance.now() - started
    await clearCounters(identifier)
    expect(res.statusCode).toBe(429)
    // A real KDF takes about 60ms.
    expect(elapsed, `refused in ${elapsed.toFixed(1)}ms, before the KDF`).toBeLessThan(40)
  }, 120_000)

  it('an absurdly long identifier is refused without reaching a key or an event', async () => {
    const events: string[] = []
    const off = onDomainEvent((e) => { if (e.type === 'member.locked') events.push(e.identifier) })
    let res
    try {
      res = await login('x'.repeat(5000) + '@e2e.test', PASSWORD)
    } finally { off() }
    expect(res!.statusCode).toBe(401)
    expect(events, 'nothing attacker-sized reached an event').toEqual([])
  }, 120_000)
})

describe('a cross-site form cannot log anyone in', () => {
  it('the same-origin check accepts browser headers and refuses cross-site ones', () => {
    expect(sameOriginOk({ 'sec-fetch-site': 'same-origin' }, 'dev.localhost')).toBe(true)
    expect(sameOriginOk({ 'sec-fetch-site': 'none' }, 'dev.localhost'), 'typed into the address bar').toBe(true)
    expect(sameOriginOk({ 'sec-fetch-site': 'cross-site' }, 'dev.localhost')).toBe(false)
    expect(sameOriginOk({ origin: 'http://dev.localhost' }, 'dev.localhost'), 'older browsers send Origin').toBe(true)
    expect(sameOriginOk({ origin: 'http://evil.example' }, 'dev.localhost')).toBe(false)
    expect(sameOriginOk({}, 'dev.localhost'), 'neither header: not a browser').toBe(false)
  })

  it('a cross-site POST is refused before any credential is checked', async () => {
    const { identifier } = await makeLocalMember('csrf')
    await clearCounters(identifier)
    const res = await app.inject({
      method: 'POST', url: '/auth/local/login',
      headers: { ...H, 'sec-fetch-site': 'cross-site' },
      payload: { identifier, password: PASSWORD },
    })
    expect(res.statusCode).toBe(403)
    // The refused attempt is not counted as a failure.
    expect((await login(identifier, PASSWORD)).statusCode).toBe(200)
  }, 120_000)
})

// No per-account lockout: OWASP warns lockouts can be used to deny service to others. NIST SP
// 800-63B-4 §3.2.2 caps failures at 100 and uses growing waits and source signals instead.
describe('an attacker cannot lock the owner out, and brute force is still slowed', () => {
  const ATTACKER = '203.0.113.66'
  const OWNER = '198.51.100.7'

  it("failures from the attacker's IP do not stop the owner signing in from another IP", async () => {
    const { identifier } = await makeLocalMember('dos-owner')
    await clearCounters()
    for (let i = 0; i < LIMITS.pairFree + 3; i++) await login(identifier, 'wrong', H, ATTACKER)
    expect((await login(identifier, PASSWORD, H, OWNER)).statusCode, 'the owner, elsewhere').toBe(200)
  }, 180_000)

  it('brute force from one IP gets a doubling wait, refused before the KDF runs', async () => {
    const { identifier } = await makeLocalMember('dos-brute')
    await clearCounters()
    for (let i = 0; i < LIMITS.pairFree; i++) expect((await login(identifier, 'wrong', H, ATTACKER)).statusCode).toBe(401)
    const started = performance.now()
    const waiting = await login(identifier, PASSWORD, H, ATTACKER)
    const elapsed = performance.now() - started
    expect(waiting.statusCode, 'the right password inside the wait').toBe(429)
    expect(Number(waiting.headers['retry-after'])).toBe(LIMITS.baseDelayS)
    expect(elapsed, `refused in ${elapsed.toFixed(1)}ms, before the KDF`).toBeLessThan(40)
    // Expire the wait. The next failure doubles it.
    await app.valkey.set(keysOf(identifier, ATTACKER).pairWait, String(Date.now() - 1), 'EX', 60)
    expect((await login(identifier, 'wrong', H, ATTACKER)).statusCode).toBe(401)
    const doubled = await login(identifier, PASSWORD, H, ATTACKER)
    expect(doubled.statusCode).toBe(429)
    expect(Number(doubled.headers['retry-after'])).toBe(LIMITS.baseDelayS * 2)
  }, 180_000)

  it('at the failure cap a new source is refused and a known one is not', async () => {
    const { identifier } = await makeLocalMember('dos-cap')
    await clearCounters()
    // The owner signed in from home once.
    expect((await login(identifier, PASSWORD, H, OWNER)).statusCode).toBe(200)
    // Many sources, each under its own free budget.
    for (let i = 0; i < 12; i++) await login(identifier, 'wrong', H, `203.0.113.${100 + i}`)
    expect((await login(identifier, PASSWORD, H, '192.0.2.10')).statusCode, 'a brand-new device, below the cap').toBe(200)

    const locks: string[] = []
    const off = onDomainEvent((e) => { if (e.type === 'member.locked') locks.push(e.identifier) })
    try {
      // Seed the address one short of the cap and let a real failure reach it.
      await app.valkey.set(keysOf(identifier).account, String(LIMITS.accountMax - 1), 'EX', 600)
      expect((await login(identifier, 'wrong', H, '203.0.113.200')).statusCode).toBe(401)
      // At the cap, the right password from a new source is the same 401 as a wrong one.
      expect((await login(identifier, PASSWORD, H, '192.0.2.11')).statusCode, 'a new source at the cap').toBe(401)
    } finally { off() }
    expect(locks, 'the cap is announced once, by identifier').toEqual([identifier])
    // The owner's known source is not held to it, and its success clears the count.
    expect((await login(identifier, PASSWORD, H, OWNER)).statusCode, 'the owner at home').toBe(200)
    expect((await login(identifier, PASSWORD, H, '192.0.2.11')).statusCode, 'and then anywhere').toBe(200)
  }, 180_000)

  it('the throttle is per identifier and source, not per tenant', async () => {
    const victim = await makeLocalMember('lock-victim')
    const bystander = await makeLocalMember('lock-bystander')
    await clearCounters()
    for (let i = 0; i < LIMITS.pairFree; i++) await login(victim.identifier, 'wrong', H, ATTACKER)
    expect((await login(victim.identifier, PASSWORD, H, ATTACKER)).statusCode).toBe(429)
    expect((await login(bystander.identifier, PASSWORD, H, OWNER)).statusCode, 'a different account is unaffected').toBe(200)
  }, 180_000)
})

describe('local is a connection, so the lockout guard can see it', () => {
  it('the effective set and the connection list both carry local when the tenant enables it', async () => {
    const { resolveLoginConnections } = await import('../auth/login-methods.js')
    const { resolveLogin } = await import('../routes/auth.js')
    await setLocalLogin(true)
    const available = await resolveLogin(db, { id: TENANT, plan: 'business' } as Tenant)
    expect(available.methods.has('local'), 'the effective set').toBe(true)
    const list = await resolveLoginConnections(db, { plan: 'business' })
    expect(list.some((c) => c.kind === 'local'), 'the connection list').toBe(true)
    // No IdP behind it, so no groups are trusted.
    const local = list.find((c) => c.kind === 'local')!
    expect(local.trustGroups).toBe(false)
  }, 120_000)

  it('a deployment ceiling that excludes local removes it from the effective set', async () => {
    const { resolveAvailableLogin } = await import('../auth/login-methods.js')
    await setLocalLogin(true)
    // A loader with no tenant OIDC keeps this about the ceiling only.
    const available = await resolveAvailableLogin(db, { plan: 'business' }, async () => null, 'tenant-oidc,platform-oidc')
    expect(available.methods.has('local'), 'excluded by the ceiling').toBe(false)
  }, 120_000)

  it('local can be the only method in the effective set', async () => {
    // An admin cannot disable the last sign-in method. A ceiling of just local models that state.
    const { resolveAvailableLogin } = await import('../auth/login-methods.js')
    await setLocalLogin(true)
    const onlyLocal = await resolveAvailableLogin(db, { plan: 'business' }, async () => null, 'local')
    expect([...onlyLocal.methods]).toEqual(['local'])
    const others = [...onlyLocal.methods].filter((m) => m !== 'local')
    expect(others.length, 'nothing else would be left').toBe(0)
  }, 120_000)
})

describe('changing a password evicts everyone else, and cannot grow one on an SSO account', () => {
  const DEV = { host: HOST, authorization: 'Bearer dev-token', 'content-type': 'application/json' }

  it('an OIDC member cannot acquire a password here', async () => {
    // dev-token is `dev-user`, an OIDC member with no credential row. An upsert here would add
    // an unauthorised password to an SSO account.
    await setLocalLogin(true)
    const res = await app.inject({
      method: 'POST', url: '/auth/local/password', headers: DEV,
      payload: { currentPassword: 'anything', newPassword: 'a-brand-new-passphrase' },
    })
    expect(res.statusCode, 'not available, and not a hint about why').toBe(404)
    const rows = await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = 'dev-user'`
    expect(rows.length, 'and nothing was written').toBe(0)
  }, 120_000)

  it('the wrong current password is refused, and the stored hash is untouched', async () => {
    const { sub, identifier } = await makeLocalMember('change-wrong')
    await clearCounters(identifier)
    const before = (await db.sql<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE member_sub = ${sub}`)[0]!
    // Sign in as that member and use the session cookie.
    const signed = await login(identifier, PASSWORD)
    expect(signed.statusCode).toBe(200)
    const sid = signed.cookies.find((c) => c.name === 'wks_sess')!.value
    const res = await app.inject({
      method: 'POST', url: '/auth/local/password',
      headers: { host: HOST, 'content-type': 'application/json', cookie: `wks_sess=${sid}` },
      payload: { currentPassword: 'not-the-current-one', newPassword: 'a-brand-new-passphrase' },
    })
    expect(res.statusCode, 'the current password is checked, session or no session').toBe(403)
    const after = (await db.sql<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE member_sub = ${sub}`)[0]!
    expect(after.password_hash).toBe(before.password_hash)
  }, 120_000)

  it('a blocklisted new password is refused on change, and the stored hash is untouched', async () => {
    const { sub, identifier } = await makeLocalMember('change-blocked')
    await clearCounters(identifier)
    const before = (await db.sql<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE member_sub = ${sub}`)[0]!
    const signed = await login(identifier, PASSWORD)
    const sid = signed.cookies.find((c) => c.name === 'wks_sess')!.value
    const res = await app.inject({
      method: 'POST', url: '/auth/local/password',
      headers: { host: HOST, 'content-type': 'application/json', cookie: `wks_sess=${sid}` },
      payload: { currentPassword: PASSWORD, newPassword: 'password12345678' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ code: 'breached_password' })
    expect(res.body, 'the password is never echoed').not.toContain('password12345678')
    const after = (await db.sql<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE member_sub = ${sub}`)[0]!
    expect(after.password_hash).toBe(before.password_hash)
  }, 120_000)

  it('the right current password changes it and signs out other sessions', async () => {
    const { sub, identifier } = await makeLocalMember('change-ok')
    await clearCounters(identifier)
    const first = await login(identifier, PASSWORD)
    const second = await login(identifier, PASSWORD)
    const keep = first.cookies.find((c) => c.name === 'wks_sess')!.value
    const doomed = second.cookies.find((c) => c.name === 'wks_sess')!.value
    const NEXT = 'the-next-passphrase-please'
    const res = await app.inject({
      method: 'POST', url: '/auth/local/password',
      headers: { host: HOST, 'content-type': 'application/json', cookie: `wks_sess=${keep}` },
      payload: { currentPassword: PASSWORD, newPassword: NEXT },
    })
    expect(res.statusCode, res.body).toBe(204)
    expect(await app.valkey.get(`sess:${doomed}`), 'the other session was signed out').toBeNull()
    expect(await app.valkey.get(`sess:${keep}`), 'the tab they typed in survived').not.toBeNull()
    await clearCounters(identifier)
    expect((await login(identifier, NEXT)).statusCode, 'the new password works').toBe(200)
    await clearCounters(identifier)
    expect((await login(identifier, PASSWORD)).statusCode, 'and the old one does not').toBe(401)
    void sub
  }, 180_000)

  it('the spared session stays in the index and can still be revoked', async () => {
    // Dropping the index entry would leave a live session that later revocations cannot find.
    const { destroyMemberSessions, createSession } = await import('../auth/session.js')
    const sub = `wlocal_sess-${STAMP}`
    subs.push(sub)
    const keep = await createSession(app.valkey, { tenantId: TENANT, sub, email: null, role: 'member', groups: [] })
    const other = await createSession(app.valkey, { tenantId: TENANT, sub, email: null, role: 'member', groups: [] })
    await destroyMemberSessions(app.valkey, TENANT, sub, keep)
    expect(await app.valkey.get(`sess:${other}`), 'the other session is gone').toBeNull()
    expect(await app.valkey.get(`sess:${keep}`), 'the current one survived').not.toBeNull()
    await destroyMemberSessions(app.valkey, TENANT, sub)
    expect(await app.valkey.get(`sess:${keep}`), 'the survivor was still findable').toBeNull()
  }, 120_000)
})

describe('timing and guard properties', () => {
  it('unknown and capped identifiers still run a real KDF', async () => {
    // Skipping verification would reveal those states through response time.
    const { identifier } = await makeLocalMember('kdf-both')
    await clearCounters(identifier)
    const timed = async (fn: () => Promise<unknown>) => { const t = performance.now(); await fn(); return performance.now() - t }
    const real = await timed(() => login(identifier, 'wrong-but-real-account'))
    const unknown = await timed(() => login(`ghost-kdf-${STAMP}@e2e.test`, 'wrong'))
    await app.valkey.set(keysOf(identifier).account, String(LIMITS.accountMax), 'EX', 60)
    const locked = await timed(() => login(identifier, PASSWORD))
    await clearCounters(identifier)
    // An early return would be about 100x faster, so a 5x margin is enough.
    expect(unknown, `unknown ${unknown.toFixed(0)}ms vs real ${real.toFixed(0)}ms`).toBeGreaterThan(real / 5)
    expect(locked, `locked ${locked.toFixed(0)}ms vs real ${real.toFixed(0)}ms`).toBeGreaterThan(real / 5)
  }, 180_000)

  it('the route refuses to switch local off when it is the only way in', async () => {
    const H2 = { host: HOST, authorization: 'Bearer dev-token', 'content-type': 'application/json' }
    await setLocalLogin(true)
    // Disable the tenant's OIDC connections so local is the only method.
    const enabled = await adminPool<{ id: string }[]>`SELECT id FROM tenant_oidc WHERE tenant_id = ${TENANT} AND enabled`
    await adminPool`UPDATE tenant_oidc SET enabled = false WHERE tenant_id = ${TENANT}`
    try {
      const res = await app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H2, payload: { localLoginEnabled: false } })
      expect(res.statusCode, res.body).toBe(409)
      expect(res.json()).toMatchObject({ code: 'login_lockout' })
      const [pref] = await adminPool<{ local_login_enabled: boolean }[]>`SELECT local_login_enabled FROM tenant_login_prefs WHERE tenant_id = ${TENANT}`
      expect(pref?.local_login_enabled, 'and nothing was written').toBe(true)
    } finally {
      for (const c of enabled) await adminPool`UPDATE tenant_oidc SET enabled = true WHERE id = ${c.id}`
    }
  }, 180_000)

  it('a member in FGA but missing from the database is refused, not a crash', async () => {
    const { establishMemberSession } = await import('../auth/session.js')
    const ghost = `wlocal_ghost-${STAMP}`
    subs.push(ghost)
    const { writeTuples, deleteTuples } = await import('@wikistead/authz')
    await writeTuples(fgaClient, [{ user: `user:${ghost}`, relation: 'member', object: `tenant:${TENANT}` }])
    try {
      await expect(
        establishMemberSession({ db, fga: fgaClient, valkey: app.valkey }, { id: TENANT, plan: 'business', seatQuantity: null }, { sub: ghost }, { localIdentity: true }),
      ).rejects.toMatchObject({ statusCode: 403 })
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${ghost}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
    }
  }, 120_000)
})

describe('an outage is not a credential failure', () => {
  it('an infrastructure error surfaces as a 500, not as "invalid credentials"', async () => {
    // The route turns session refusals into 401s but must not hide a broken dependency the same way.
    const { identifier } = await makeLocalMember('outage')
    await clearCounters(identifier)
    const realCheck = fgaClient.check.bind(fgaClient)
    ;(fgaClient as unknown as { check: unknown }).check = async () => { throw new Error('FGA unreachable') }
    try {
      const res = await login(identifier, PASSWORD)
      expect(res.statusCode, 'a broken dependency is a 500').toBe(500)
      expect(res.body, 'and never claims the credentials were wrong').not.toContain('invalid credentials')
    } finally {
      ;(fgaClient as unknown as { check: unknown }).check = realCheck
    }
  }, 120_000)
})
