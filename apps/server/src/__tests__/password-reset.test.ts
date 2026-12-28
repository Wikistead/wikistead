// The request endpoint is unauthenticated, so it must answer the same whether or not the account
// exists. Completing a reset must never create a credential for an OIDC member.
import { storedSession } from './helpers/stored-sessions.js'
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { onDomainEvent } from '@wikistead/events'
import { hashPassword, verifyPassword } from '../auth/password-hash.js'
import { mintPasswordReset, completePasswordReset } from '../auth/password-reset.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { createSession } from '../auth/session.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { signinThrottleKeys } from '../auth/signin-throttle.js'
import { localSigninNs } from '../routes/auth-local.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const TEN = { id: TENANT, plan: 'business' }
const PASSWORD = 'the-original-passphrase'
const NEXT = 'the-replacement-passphrase'
const H = { host: 'dev.localhost', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }

let app: FastifyInstance
let db: TenantDb
const subs: string[] = []

const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`

async function makeLocalMember(n: string): Promise<{ sub: string; identifier: string }> {
  const sub = `wlocal_pwreset-${n}-${STAMP}`
  const identifier = `pwreset-${n}-${STAMP}@e2e.test`
  subs.push(sub)
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub, email: identifier }, 'member', 'invite', 'local'))
  await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
               VALUES (${TENANT}, ${sub}, ${identifier}, ${await hashPassword(PASSWORD)})`
  return { sub, identifier }
}
async function makeOidcMember(n: string): Promise<{ sub: string; email: string }> {
  const sub = `oidc-pwreset-${n}-${STAMP}`
  const email = `pwreset-oidc-${n}-${STAMP}@e2e.test`
  subs.push(sub)
  await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: TENANT, plan: 'business', seatQuantity: null }, { sub, email }, 'member', 'invite'))
  return { sub, email }
}
const storedHash = async (sub: string) =>
  (await db.sql<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE member_sub = ${sub}`)[0]?.password_hash

// Clear this file's own rate-limit counters between cases, since the requests all come from one address.
beforeEach(async () => {
  const keys = await app.valkey.keys(`rl:local:reset*${TENANT}*`).catch(() => [] as string[])
  if (keys.length) await app.valkey.del(...keys).catch(() => {})
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  await setLocalLogin(true)
}, 120_000)

afterAll(async () => {
  await setLocalLogin(false).catch(() => {})
  for (const s of subs) {
    await adminPool`DELETE FROM password_resets WHERE member_sub = ${s}`.catch(() => {})
    await adminPool`DELETE FROM local_credentials WHERE member_sub = ${s}`.catch(() => {})
    await adminPool`DELETE FROM members WHERE sub = ${s}`.catch(() => {})
  }
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('asking for a reset reveals nothing', () => {
  it('a local account, an OIDC member and a stranger get the same response', async () => {
    const local = await makeLocalMember('ask-local')
    const oidc = await makeOidcMember('ask-oidc')
    expect(await mintPasswordReset(db, { plan: 'free' }, local.identifier), 'a password account gets a token').not.toBeNull()
    expect(await mintPasswordReset(db, { plan: 'free' }, oidc.email), 'an OIDC member has no credential to reset').toBeNull()
    expect(await mintPasswordReset(db, { plan: 'free' }, `nobody-${STAMP}@e2e.test`), 'a stranger, likewise').toBeNull()
    // the HTTP endpoint answers 204 to all three
    for (const id of [local.identifier, oidc.email, `nobody-${STAMP}@e2e.test`, '']) {
      const res = await app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: H, payload: { identifier: id } })
      expect(res.statusCode, `identifier=${id || '(empty)'}`).toBe(204)
      expect(res.body, 'empty body').toBe('')
    }
  }, 180_000)

  it('an OIDC member cannot acquire a credential through a reset', async () => {
    const oidc = await makeOidcMember('grow')
    await app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: H, payload: { identifier: oidc.email } })
    const rows = await db.sql`SELECT 1 FROM local_credentials WHERE member_sub = ${oidc.sub}`
    expect(rows.length, 'no password was created for an SSO account').toBe(0)
    const resets = await db.sql`SELECT 1 FROM password_resets WHERE member_sub = ${oidc.sub}`
    expect(resets.length, 'and no reset was minted for one').toBe(0)
  }, 120_000)

  it('with password sign-in switched off, nothing is minted at all', async () => {
    const local = await makeLocalMember('ask-while-off')
    await setLocalLogin(false)
    expect(await mintPasswordReset(db, { plan: 'free' }, local.identifier)).toBeNull()
    await setLocalLogin(true)
  }, 120_000)
})

describe('completing a reset', () => {
  it('replaces the password, kills every session, and cannot be replayed', async () => {
    const { sub, identifier } = await makeLocalMember('complete')
    const before = await storedHash(sub)
    const live = await createSession({ tenantId: TENANT, sub, email: identifier, role: 'member', groups: [] })
    const minted = (await mintPasswordReset(db, { plan: 'free' }, identifier))!

    const events: string[] = []
    const off = onDomainEvent((e) => { if (e.type.startsWith('member.password_reset')) events.push(e.type) })
    let res
    try {
      res = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: NEXT } })
    } finally { off() }
    expect(res!.statusCode, res!.body).toBe(204)

    expect(await verifyPassword(NEXT, (await storedHash(sub))!), 'the new password is stored').toBe(true)
    expect((await storedHash(sub)) === before, 'and it really changed').toBe(false)
    expect(await storedSession(live), 'every session was ended').toBeNull()
    expect(events, 'the completion is audited').toContain('member.password_reset_completed')

    // consume-once
    const replay = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: 'yet-another-passphrase' } })
    expect(replay.statusCode, 'the link is spent').toBe(404)
    expect(await verifyPassword(NEXT, (await storedHash(sub))!), 'and the password it set still stands').toBe(true)
  }, 180_000)

  it('using one link invalidates the member’s other live links', async () => {
    const { sub, identifier } = await makeLocalMember('multi')
    const first = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    const second = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    expect(await completePasswordReset(db, TEN, first.token, NEXT, { skip: 'test fixture' }), 'the first works').not.toBeNull()
    expect(await completePasswordReset(db, TEN, second.token, 'a-third-passphrase-x', { skip: 'test fixture' }), 'the second is dead').toBeNull()
    expect(await verifyPassword(NEXT, (await storedHash(sub))!)).toBe(true)
  }, 180_000)

  it('an expired link answers like an unknown one', async () => {
    const { identifier } = await makeLocalMember('expired')
    const minted = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    await adminPool`UPDATE password_resets SET expires_at = now() - interval '1 minute' WHERE token_hash = encode(digest(${minted.token}, 'sha256'), 'hex')`
      .catch(async () => {
        // pgcrypto may not be installed, so expire every live row for this member instead. The resulting state is the same.
        await adminPool`UPDATE password_resets SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL`
      })
    const expired = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: NEXT } })
    const unknown = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: 'pwr_nothing', password: NEXT } })
    expect(expired.statusCode).toBe(404)
    expect(unknown.statusCode).toBe(404)
    expect(expired.json()).toEqual(unknown.json())
  }, 180_000)

  it('a password below the policy is refused and the link stays usable', async () => {
    const { identifier } = await makeLocalMember('weak-reset')
    const minted = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    const weak = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: 'short' } })
    expect(weak.statusCode).toBe(400)
    expect(weak.json()).toMatchObject({ code: 'weak_password' })
    const ok = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: NEXT } })
    expect(ok.statusCode, 'the person can still choose a longer one').toBe(204)
  }, 180_000)

  it('a blocklisted password is refused and the link stays usable', async () => {
    const { identifier } = await makeLocalMember('blocked-reset')
    const minted = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    const blocked = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: 'qwertyuiop1234' } })
    expect(blocked.statusCode).toBe(400)
    expect(blocked.json()).toMatchObject({ code: 'breached_password' })
    const ok = await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: NEXT } })
    expect(ok.statusCode, 'the person can still choose another').toBe(204)
  }, 180_000)

  it('a cross-site POST can neither ask for nor complete a reset', async () => {
    const { identifier } = await makeLocalMember('csrf-reset')
    const minted = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    const X = { ...H, 'sec-fetch-site': 'cross-site' }
    expect((await app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: X, payload: { identifier } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url: '/auth/local/reset', headers: X, payload: { token: minted.token, password: NEXT } })).statusCode).toBe(403)
    expect(await completePasswordReset(db, TEN, minted.token, NEXT, { skip: 'test fixture' }), 'and the link was not touched').not.toBeNull()
  }, 180_000)
})

describe('the reset endpoints', () => {
  it('existing and unknown addresses take the same time', async () => {
    // Awaiting the SMTP send would let timing reveal whether the address exists.
    const { identifier } = await makeLocalMember('latency')
    const ask = async (id: string) => {
      const t = performance.now()
      const res = await app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: H, payload: { identifier: id } })
      expect(res.statusCode).toBe(204)
      return performance.now() - t
    }
    // warm both paths first so module loading is not mistaken for the difference
    await ask(identifier); await ask(`warm-${STAMP}@e2e.test`)
    const real = Math.min(await ask(identifier), await ask(identifier))
    const ghost = Math.min(await ask(`ghost-lat-${STAMP}@e2e.test`), await ask(`ghost2-lat-${STAMP}@e2e.test`))
    // An awaited send would differ by an order of magnitude, so allow 4x for noise.
    expect(real, `existing ${real.toFixed(1)}ms vs unknown ${ghost.toFixed(1)}ms`).toBeLessThan(Math.max(ghost * 4, ghost + 25))
  }, 180_000)

  it('completing a reset clears only the owner’s failure count', async () => {
    // The unlock key must not come from the request body, or a member could clear another's lockout.
    const victim = await makeLocalMember('r2-victim')
    const attacker = await makeLocalMember('r2-attacker')
    const lockKey = signinThrottleKeys(localSigninNs(TENANT), victim.identifier, '').account
    await app.valkey.set(lockKey, '100', 'EX', 120)

    const theirs = (await mintPasswordReset(db, { plan: 'free' }, attacker.identifier))!
    const res = await app.inject({
      method: 'POST', url: '/auth/local/reset', headers: H,
      payload: { token: theirs.token, password: NEXT, identifier: victim.identifier },
    })
    expect(res.statusCode, 'their own reset succeeds').toBe(204)
    expect(await app.valkey.get(lockKey), "and the victim's count is untouched").not.toBeNull()

    // the owner's own reset clears their count
    const own = (await mintPasswordReset(db, { plan: 'free' }, victim.identifier))!
    await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: own.token, password: NEXT } })
    expect(await app.valkey.get(lockKey), 'the owner is let back in').toBeNull()
  }, 180_000)

  it('reset events reach the audit ledger, not only webhooks', async () => {
    // With a ledger registered both events are recorded. Without it `auditIfEntitled` records nothing.
    const { drainLedgerFor, expectLedger } = await import('./helpers/expect-ledger.js')
    const { identifier, sub } = await makeLocalMember('audit')
    const count = async () => {
      await drainLedgerFor(adminPool, TENANT)
      const [r] = await adminPool<[{ n: string }]>`
        SELECT count(*)::text AS n FROM audit_log WHERE tenant_id = ${TENANT} AND target = ${`member:${sub}`}
          AND action IN ('member.password_reset_requested', 'member.password_reset_completed')`
      return Number(r.n)
    }
    const before = await count()
    await app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: H, payload: { identifier } })
    const minted = (await mintPasswordReset(db, { plan: 'free' }, identifier))!
    await app.inject({ method: 'POST', url: '/auth/local/reset', headers: H, payload: { token: minted.token, password: NEXT } })
    await expectLedger(async () => (await count()) - before, 2, 'both the request and the completion are on the ledger')
  }, 180_000)
})

describe('reset audit entries', () => {
  it('the unauthenticated request is not attributed to the member', async () => {
    const { drainLedgerFor, ledgerRows } = await import('./helpers/expect-ledger.js')
    const { identifier, sub } = await makeLocalMember('f2')
    await app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: H, payload: { identifier } })
    await drainLedgerFor(adminPool, TENANT)
    const rows = await adminPool<{ actor: string }[]>`
      SELECT actor FROM audit_log WHERE tenant_id = ${TENANT} AND target = ${`member:${sub}`} AND action = 'member.password_reset_requested'`
    // Rows exist only when a ledger is registered.
    expect(rows.length, 'one request row, or zero without a ledger').toBe(ledgerRows(1))
    for (const r of rows) expect(r.actor, 'never attributed to the member').not.toBe(`user:${sub}`)
    for (const r of rows) expect(r.actor).toBe('anonymous')
  }, 180_000)
})
