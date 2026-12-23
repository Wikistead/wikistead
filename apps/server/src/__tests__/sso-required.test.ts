import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { buildApp } from '../app.js'
import { hashPassword } from '../auth/password-hash.js'
import { resolveSsoStance } from '../auth/sso-stance.js'
import { assertNotLastWayIn, resolveLoginConnections } from '../auth/login-methods.js'
import { completePasswordReset, mintPasswordReset, mintPasswordSetup } from '../auth/password-reset.js'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import { auditLedgerRegistered } from '../audit/sink.js'
import { drainLedgerFor } from './helpers/expect-ledger.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const T = 'tenant_tssoreq'
const ADMIN = 'dev-user'
// E is an administrator: turning the setting on requires an exempt administrator with a password, since
// an exempt ordinary member could sign in during an IdP outage but fix nothing. Rows 3-5 do not depend
// on the role.
const E = 'tssoreq-exempt' // exempt administrator, holds a password
const N = 'tssoreq-normal' // not exempt, holds a password
const PW = 'correct horse battery st4ple!'
const H = { host: 'tssoreq.localhost', authorization: 'Bearer dev-token' }
const anon = { host: 'tssoreq.localhost', origin: 'http://tssoreq.localhost' } // origin is required by the login route's CSRF check
const asTenant = (id: string): Tenant => ({ id, slug: 'tssoreq', plan: 'free', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let connId: string

const adminTuples = [
  { user: `user:${ADMIN}`, relation: 'member', object: `tenant:${T}` },
  { user: `user:${ADMIN}`, relation: 'admin', object: `tenant:${T}` },
  // membership is the authority (establishMemberSession refuses a sub with no member tuple)
  { user: `user:${E}`, relation: 'member', object: `tenant:${T}` },
  { user: `user:${N}`, relation: 'member', object: `tenant:${T}` },
]

// Every app here mounts the audit drain, which moves rows from audit_outbox to audit_log every 3 s,
// so drain first, then read audit_log rows written since `since`.
const auditedSince = async (action: string, since: Date): Promise<boolean> => {
  await drainLedgerFor(admin, T)
  const [row] = await admin`SELECT action FROM audit_log WHERE tenant_id = ${T} AND action = ${action} AND at >= ${since} LIMIT 1`
  return row !== undefined
}
const dbNow = async (): Promise<Date> => (await admin<[{ now: Date }]>`SELECT now() AS now`)[0].now

const setStance = (on: boolean) => admin`UPDATE tenant_login_prefs SET sso_required = ${on} WHERE tenant_id = ${T}`

beforeAll(async () => {
  await admin`INSERT INTO tenants (id, slug, plan) VALUES (${T}, 'tssoreq', 'free') ON CONFLICT (slug) DO NOTHING`
  await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${T}`
  await admin`DELETE FROM local_credentials WHERE tenant_id = ${T}`
  await admin`DELETE FROM password_resets WHERE tenant_id = ${T}`
  await admin`DELETE FROM tenant_oidc WHERE tenant_id = ${T}`
  for (const sub of [ADMIN, E, N]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${sub}, ${sub + '@tssoreq.test'}, ${sub === N ? 'member' : 'admin'})
                ON CONFLICT (tenant_id, sub) DO UPDATE SET role = EXCLUDED.role, deactivated_at = NULL`
  }
  const hash = await hashPassword(PW)
  for (const sub of [E, N]) {
    await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash) VALUES (${T}, ${sub}, ${sub + '@tssoreq.test'}, ${hash})
                ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = EXCLUDED.password_hash`
  }
  await admin`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled, sso_required) VALUES (${T}, TRUE, FALSE)
              ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = TRUE, sso_required = FALSE`
  connId = randomUUID()
  await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, client_secret_enc, scopes, redirect_uri, enabled, sort)
              VALUES (${connId}, ${T}, 'https://idp.tssoreq.test', 'tssoreq-client', NULL, 'openid email', 'http://tssoreq.localhost/auth/callback', true, 0)`
  for (const t of adminTuples) await writeTuples(fgaClient, [t]).catch(() => {})
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(T))
}, 120_000)

afterAll(async () => {
  for (const t of adminTuples) await deleteTuples(fgaClient, [t]).catch(() => {})
  for (const tbl of ['sso_exemptions', 'password_resets', 'local_credentials', 'tenant_oidc', 'tenant_login_prefs', 'audit_outbox', 'audit_log', 'members']) {
    await admin.unsafe(`DELETE FROM ${tbl} WHERE tenant_id = '${T}'`).catch(() => {})
  }
  await admin`DELETE FROM tenants WHERE id = ${T}`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 60_000)

describe('turning the setting on', () => {
  it('requires a federated method and an exempt admin with a password, and audits', async () => {
    const since = await dbNow()
    await admin`UPDATE tenant_oidc SET enabled = FALSE WHERE tenant_id = ${T}`
    const noIdp = await app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: { ssoRequired: true } })
    expect(noIdp.statusCode).toBe(409)
    expect(noIdp.json().code).toBe('own_idp_required')
    await admin`UPDATE tenant_oidc SET enabled = TRUE WHERE tenant_id = ${T}`
    const noExempt = await app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: { ssoRequired: true } })
    expect(noExempt.statusCode).toBe(409)
    expect(noExempt.json().code).toBe('sso_exemption_required')
    const grant = await app.inject({ method: 'PUT', url: `/admin/sso-exemptions/${E}`, headers: H })
    expect(grant.statusCode).toBe(204)
    const on = await app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: { ssoRequired: true } })
    expect(on.statusCode).toBe(204)
    // present only when an audit ledger is configured, and the no-op without one is checked too.
    expect(await auditedSince('tenant.sso_required_on', since), 'the switch is in the ledger, in-tx (iff registered)').toBe(auditLedgerRegistered())
    expect((await resolveSsoStance(db, { plan: 'free' })).biting).toBe(true)
  }, 60_000)

  it('refuses exempting a non-member and revoking the last exemption while on', async () => {
    const ghost = await app.inject({ method: 'PUT', url: '/admin/sso-exemptions/no-such-member', headers: H })
    expect(ghost.statusCode).toBe(404)
    const last = await app.inject({ method: 'DELETE', url: `/admin/sso-exemptions/${E}`, headers: H })
    expect(last.statusCode).toBe(409)
    expect(last.json().code).toBe('sso_exemption_required')
  })
})

describe('stance table rows 1-3 cover sign-in methods while enforced', () => {
  it('hides local and platform methods (rows 1-2)', async () => {
    const conns = await resolveLoginConnections(db, { plan: 'free' })
    expect(conns.map((c) => c.kind).sort()).toEqual(['oidc'])
    const view = (await app.inject({ method: 'GET', url: '/admin/login-methods', headers: H })).json()
    // `testEvidence` does not affect the setting.
    expect(view.ssoRequired).toMatchObject({ selected: true, biting: true })
    expect(view.methods.local.selected, 'selection should be kept').toBe(true)
    expect(view.methods.local.effective).toBe(false)
    expect(view.methods.local.blockedByStance, 'row should show the reason').toBe(true)
  })

  it('row 3 lets the exempt member in and refuses others like a wrong password', async () => {
    const login = (identifier: string, password: string) =>
      app.inject({ method: 'POST', url: '/auth/local/login', headers: anon, payload: { identifier, password } })
    const exempt = await login(`${E}@tssoreq.test`, PW)
    expect(exempt.statusCode, 'exempt member should sign in').toBeLessThan(400)
    const blocked = await login(`${N}@tssoreq.test`, PW)
    const wrongPw = await login(`${N}@tssoreq.test`, 'not-the-password-1!')
    expect(blocked.statusCode).toBe(wrongPw.statusCode)
    expect(blocked.body, 'should match the wrong-password response').toBe(wrongPw.body)
  }, 60_000)
})

describe('stance table rows 4-5 cover password reset', () => {
  it('creates a reset link only for the exempt member', async () => {
    expect(await mintPasswordReset(db, { plan: 'free' }, `${E}@tssoreq.test`), 'exempt: minted').not.toBeNull()
    expect(await mintPasswordReset(db, { plan: 'free' }, `${N}@tssoreq.test`), 'non-exempt: null').toBeNull()
  })

  it('refuses a non-exempt reset without spending the link, which works once exempted', async () => {
    await setStance(false)
    const minted = await mintPasswordReset(db, { plan: 'free' }, `${N}@tssoreq.test`)
    expect(minted).not.toBeNull()
    await setStance(true)
    expect(await completePasswordReset(db, asTenant(T), minted!.token, `${PW}x2!`, { skip: 'test fixture' }), 'refused while blocked').toBeNull()
    const [row] = await admin`SELECT used_at FROM password_resets WHERE member_sub = ${N} AND tenant_id = ${T} ORDER BY expires_at DESC LIMIT 1`
    expect(row!.used_at, 'link should be unspent').toBeNull()
    await app.inject({ method: 'PUT', url: `/admin/sso-exemptions/${N}`, headers: H })
    expect(await completePasswordReset(db, asTenant(T), minted!.token, `${PW}x2!`, { skip: 'test fixture' }), 'the same link now completes').not.toBeNull()
    await app.inject({ method: 'DELETE', url: `/admin/sso-exemptions/${N}`, headers: H })
    await admin`UPDATE local_credentials SET password_hash = ${await hashPassword(PW)} WHERE tenant_id = ${T} AND member_sub = ${N}`
  }, 60_000)

  it('rows 6-7 allow a setup link for a new exemption while enforced', async () => {
    const F = 'tssoreq-fresh'
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${T}, ${F}, 'fresh@tssoreq.test', 'member') ON CONFLICT (tenant_id, sub) DO NOTHING`
    await app.inject({ method: 'PUT', url: `/admin/sso-exemptions/${F}`, headers: H })
    const setup = await mintPasswordSetup(db, F)
    expect(setup, 'row 6: setup link expected').not.toBeNull()
    expect(await completePasswordReset(db, asTenant(T), setup!.token, `${PW}x3!`, { skip: 'test fixture' }), 'row 5 for an exempt member: completes').not.toBeNull()
    await app.inject({ method: 'DELETE', url: `/admin/sso-exemptions/${F}`, headers: H })
  }, 60_000)
})

describe('stance table rows 8-9 block new password members while enforced', () => {
  it('refuses local invites with a reason and treats accepting one as a dead link', async () => {
    const { createInvite, acceptLocalInvite } = await import('../auth/invites.js')
    await expect(
      createInvite(db, { tenantId: T, plan: 'free', invitedBy: ADMIN, email: 'new@tssoreq.test', role: 'member', kind: 'local', seatQuantity: null }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'sso_required' })
    await setStance(false)
    const inv = await createInvite(db, { tenantId: T, plan: 'free', invitedBy: ADMIN, email: 'new@tssoreq.test', role: 'member', kind: 'local', seatQuantity: null })
    await setStance(true)
    expect(await acceptLocalInvite({ db, fga: fgaClient }, asTenant(T), inv.token, `${PW}x4!`)).toEqual({ ok: false })
  }, 60_000)
})

describe('the stance lapses on failure', () => {
  it('allows disabling the only federated connection, which lapses the stance', async () => {
    await expect(assertNotLastWayIn(db, { id: T, plan: 'free' }, connId), 'local returns once the stance lapses').resolves.toBeUndefined()
  })

  it('lapses on a corrupt secret without a 500 on password sign-in', async () => {
    await admin`UPDATE tenant_oidc SET client_secret_enc = 'bm90LXJlYWwtY2lwaGVydGV4dA==' WHERE id = ${connId}`
    const stance = await resolveSsoStance(db, { plan: 'free' })
    expect(stance, 'should be selected but lapsed').toEqual({ selected: true, biting: false })
    const r = await app.inject({ method: 'POST', url: '/auth/local/login', headers: anon, payload: { identifier: `${N}@tssoreq.test`, password: PW } })
    expect(r.statusCode, 'non-exempt member should sign in').toBeLessThan(400)
    await admin`UPDATE tenant_oidc SET client_secret_enc = NULL WHERE id = ${connId}`
  }, 60_000)

  it('turning the stance off restores everything and is audited', async () => {
    const since = await dbNow()
    const off = await app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: H, payload: { ssoRequired: false } })
    expect(off.statusCode).toBe(204)
    const view = (await app.inject({ method: 'GET', url: '/admin/login-methods', headers: H })).json()
    expect(view.ssoRequired.selected).toBe(false)
    expect(view.methods.local.effective).toBe(true)
    expect(await auditedSince('tenant.sso_required_off', since), 'audited iff a ledger is registered').toBe(auditLedgerRegistered())
  })
})
