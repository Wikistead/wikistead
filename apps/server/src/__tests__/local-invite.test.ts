import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient } from '@wikistead/authz'
import { createInvite } from '../auth/invites.js'
import { acceptLocalWithCode, addressCodeFor, closeTestValkey } from './helpers/invite-address-code.js'
import { verifyPassword } from '../auth/password-hash.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
const PASSWORD = 'invite-set-passphrase-1'
const H = { host: 'dev.localhost', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }
// /auth/local/accept rate-limits per tenant and IP, so each run uses its own address from the
// benchmarking range (198.18.0.0/15) to avoid the limit on the shared tenant.
const RUN_IP = `198.18.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`
const postAccept = (payload: Record<string, unknown>, headers: Record<string, string> = H) =>
  app.inject({ method: 'POST', url: '/auth/local/accept', headers, payload, remoteAddress: RUN_IP })

let app: FastifyInstance
let db: TenantDb
const emails: string[] = []

const email = (n: string) => { const e = `invaccept-${n}-${STAMP}@e2e.test`; emails.push(e); return e }
const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`
const makeInvite = (addr: string) =>
  createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', kind: 'local', seatQuantity: null })
const accept = (token: string, password = PASSWORD) =>
  acceptLocalWithCode({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, password)

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  await setLocalLogin(true)
}, 120_000)

afterAll(async () => {
  await setLocalLogin(false).catch(() => {})
  for (const e of emails) {
    const subs = await adminPool<{ member_sub: string }[]>`SELECT member_sub FROM local_credentials WHERE identifier = ${e}`
    for (const { member_sub } of subs) {
      await adminPool`DELETE FROM local_credentials WHERE member_sub = ${member_sub}`.catch(() => {})
      await adminPool`DELETE FROM members WHERE sub = ${member_sub}`.catch(() => {})
    }
    await adminPool`DELETE FROM invites WHERE tenant_id = ${TENANT} AND email = ${e}`.catch(() => {})
  }
  await closeTestValkey()
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('acceptance creates the member and the credential together', () => {
  it('acceptance seats the member, stores the password and mints a local subject', async () => {
    const addr = email('happy')
    const { token } = await makeInvite(addr)
    const out = await accept(token)
    expect(out.ok).toBe(true)
    const sub = (out as { ok: true; sub: string }).sub
    expect(sub.startsWith('wlocal_'), 'subject uses the local prefix').toBe(true)

    const [member] = await db.sql<{ identity_source: string }[]>`SELECT identity_source FROM members WHERE sub = ${sub}`
    expect(member?.identity_source, 'identity source is local').toBe('local')
    // `member` is a raw tenant relation, so ask FGA directly.
    const { allowed } = await fgaClient.check({ user: `user:${sub}`, relation: 'member', object: `tenant:${TENANT}` })
    expect(allowed, 'FGA membership written').toBe(true)

    const [cred] = await db.sql<{ password_hash: string; identifier: string }[]>`
      SELECT password_hash, identifier FROM local_credentials WHERE member_sub = ${sub}`
    expect(cred?.identifier, 'sign-in name is the invited address').toBe(addr)
    expect(await verifyPassword(PASSWORD, cred!.password_hash), 'stored password verifies').toBe(true)
  }, 120_000)

  it('a token is consumed only once', async () => {
    const addr = email('once')
    const { token } = await makeInvite(addr)
    expect((await accept(token)).ok).toBe(true)
    const second = await accept(token, 'a-different-passphrase-x')
    expect(second.ok, 'consumed').toBe(false)
    const rows = await db.sql`SELECT 1 FROM local_credentials WHERE identifier = ${addr}`
    expect(rows.length, 'no second credential').toBe(1)
  }, 120_000)

  it('an unknown token and disabled passwords get the same refusal', async () => {
    const liveAddr = email('switched-off')
    const live = await makeInvite(liveAddr)

    const unknown = await accept('inv_nothing-like-this')
    await setLocalLogin(false)
    const disabled = await accept(live.token)
    await setLocalLogin(true)

    for (const [name, r] of [['unknown token', unknown], ['passwords switched off', disabled]] as const) {
      expect(r.ok, name).toBe(false)
    }
    // Neither consumed the valid invite.
    expect((await accept(live.token)).ok, 'live invite survived').toBe(true)
  }, 120_000)

  it('a default invite can be accepted with a password when passwords are on', async () => {
    // The invitee picks among the sign-in methods open at acceptance time.
    const addr = email('oidc-kind-password-door')
    const issued = await createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: addr, role: 'member', seatQuantity: null })
    const r = await accept(issued.token)
    expect(r.ok, 'password accepted').toBe(true)
    const [row] = await adminPool<{ identity_source: string }[]>`SELECT identity_source FROM members WHERE tenant_id = ${TENANT} AND email = ${addr}`
    expect(row?.identity_source, 'identity source is local').toBe('local')
  }, 120_000)

  it('a weak password is refused and does not consume the invite', async () => {
    const addr = email('weak')
    const { token } = await makeInvite(addr)
    await expect(accept(token, 'short')).rejects.toMatchObject({ statusCode: 400, code: 'weak_password' })
    expect((await accept(token)).ok, 'the invite is still live').toBe(true)
  }, 120_000)

  it('a blocklisted password is refused and does not consume the invite', async () => {
    const addr = email('blocked')
    const { token } = await makeInvite(addr)
    await expect(accept(token, 'password12345678')).rejects.toMatchObject({ statusCode: 400, code: 'breached_password' })
    expect((await accept(token)).ok, 'the invite is still live').toBe(true)
  }, 120_000)

  it('a local invite cannot be issued without an email, or while passwords are off', async () => {
    // Refused at issue time, where the admin can fix it.
    await expect(
      createInvite(db, { tenantId: TENANT, plan: 'business', invitedBy: 'dev-user', email: null, role: 'member', kind: 'local', seatQuantity: null }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'invite_email_required' })
    await setLocalLogin(false)
    await expect(makeInvite(email('while-off'))).rejects.toMatchObject({ statusCode: 400, code: 'local_login_disabled' })
    await setLocalLogin(true)
  }, 120_000)

  it('the route returns 404 for a dead link and 201 with a session for a live one', async () => {
    const addr = email('http')
    const { token } = await makeInvite(addr)
    const dead = await postAccept({ token: 'inv_dead', password: PASSWORD })
    expect(dead.statusCode).toBe(404)
    const ok = await postAccept({ token, password: PASSWORD, code: await addressCodeFor(db, { id: TENANT, plan: 'business' }, token, app.valkey) })
    expect(ok.statusCode, ok.body).toBe(201)
    expect(ok.cookies.some((c) => c.name === 'wks_sess'), 'session cookie set').toBe(true)
  }, 120_000)

  it('a cross-site POST cannot accept an invite', async () => {
    const addr = email('csrf')
    const { token } = await makeInvite(addr)
    const res = await postAccept({ token, password: PASSWORD }, { ...H, 'sec-fetch-site': 'cross-site' })
    expect(res.statusCode).toBe(403)
    expect((await accept(token)).ok, 'invite untouched').toBe(true)
  }, 120_000)
})

// The name is stored so members don't appear as a bare `wlocal_` sub. It is optional on the wire so
// older clients can still accept.
describe('accepting a password invite records what to call them', () => {
  it('stores the name the acceptance was given, trimmed', async () => {
    const addr = email('named')
    const { token } = await makeInvite(addr)
    const res = await postAccept({
      token, password: PASSWORD, displayName: '  Alex Rivera  ', code: await addressCodeFor(db, { id: TENANT, plan: 'business' }, token, app.valkey),
    })
    expect(res.statusCode, res.body).toBe(201)
    const [row] = await db.sql<{ display_name: string | null }[]>`
      SELECT display_name FROM members WHERE email = ${addr}`
    expect(row?.display_name).toBe('Alex Rivera')
  }, 120_000)

  it('still accepts a request that carries no name, and leaves it unset', async () => {
    // Older clients send no name.
    const addr = email('unnamed')
    const { token } = await makeInvite(addr)
    const res = await postAccept({ token, password: PASSWORD, code: await addressCodeFor(db, { id: TENANT, plan: 'business' }, token, app.valkey) })
    expect(res.statusCode, res.body).toBe(201)
    const [row] = await db.sql<{ display_name: string | null }[]>`
      SELECT display_name FROM members WHERE email = ${addr}`
    expect(row?.display_name).toBeNull()
  }, 120_000)

  it('treats a name of only spaces as no name at all', async () => {
    const addr = email('spaces')
    const { token } = await makeInvite(addr)
    const res = await postAccept({
      token, password: PASSWORD, displayName: '   ', code: await addressCodeFor(db, { id: TENANT, plan: 'business' }, token, app.valkey),
    })
    expect(res.statusCode, res.body).toBe(201)
    const [row] = await db.sql<{ display_name: string | null }[]>`
      SELECT display_name FROM members WHERE email = ${addr}`
    expect(row?.display_name).toBeNull()
  }, 120_000)
})

describe('an invite seats only its own address, whichever sign-in method is used', () => {
  it('an invite issued for passwords is accepted at the IdP by the account that owns the address', async () => {
    // The invitee may choose the IdP; only the invited address can be seated.
    const { acceptInvite } = await import('../auth/invites.js')
    const addr = email('kind-oidc-door')
    const { token } = await makeInvite(addr)
    const sub = `oidc-idp-${STAMP}`
    const took = await acceptInvite({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, { sub, email: addr, emailVerified: true })
    expect(took, 'IdP accepts the invited address').toBe(true)
    await adminPool`DELETE FROM members WHERE sub = ${sub}`.catch(() => {})
  }, 120_000)

  it('another account gets invite_email_mismatch and the token stays usable', async () => {
    const { acceptInvite } = await import('../auth/invites.js')
    const addr = email('kind-oidc-intruder')
    const { token } = await makeInvite(addr)
    const intruder = `oidc-intruder-${STAMP}`
    await expect(acceptInvite({ db, fga: fgaClient }, { id: TENANT, plan: 'business', seatQuantity: null }, token, { sub: intruder, email: `someone-else-${STAMP}@x.test` }))
      .rejects.toMatchObject({ statusCode: 403, code: 'invite_email_mismatch' })
    const rows = await adminPool`SELECT status FROM invites WHERE tenant_id = ${TENANT} AND email = ${addr}`
    expect((rows[0] as { status: string }).status, 'invite status rolled back').toBe('pending')
    expect((await adminPool`SELECT 1 FROM members WHERE tenant_id = ${TENANT} AND sub = ${intruder}`).length, 'nobody seated').toBe(0)
    expect((await accept(token)).ok).toBe(true)
  }, 120_000)

  it('the invite-kind endpoint answers for live tokens and 404s dead ones', async () => {
    const addr = email('kind-endpoint')
    const { token } = await makeInvite(addr)
    const ok = await app.inject({ method: 'GET', url: `/auth/invite-kind?token=${encodeURIComponent(token)}`, headers: { host: 'dev.localhost' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ kind: 'local' })
    for (const bad of ['inv_nothing', '']) {
      const res = await app.inject({ method: 'GET', url: `/auth/invite-kind?token=${encodeURIComponent(bad)}`, headers: { host: 'dev.localhost' } })
      expect(res.statusCode, bad || '(empty)').toBe(404)
    }
    await accept(token)
    const spent = await app.inject({ method: 'GET', url: `/auth/invite-kind?token=${encodeURIComponent(token)}`, headers: { host: 'dev.localhost' } })
    expect(spent.statusCode).toBe(404)
  }, 120_000)

  it('a taken identifier refuses before any FGA tuple is written', async () => {
    // FGA tuples don't roll back with the transaction, so a UNIQUE violation after writing one would
    // orphan a grant. Both links are issued before either is accepted, because issuing later is refused.
    const addr = email('collision')
    const first = await makeInvite(addr)
    const second = await makeInvite(addr)
    expect((await accept(first.token)).ok).toBe(true)
    const out = await accept(second.token, 'a-second-passphrase-ok')
    expect(out.ok, 'second acceptance refused').toBe(false)
    const creds = await db.sql`SELECT 1 FROM local_credentials WHERE identifier = ${addr}`
    expect(creds.length, 'one credential').toBe(1)
  }, 120_000)
})
