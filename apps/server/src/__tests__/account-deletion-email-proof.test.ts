import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.setConfig({ testTimeout: 60_000 })
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { fgaClient } from '@wikistead/authz'
import { registerEmailDriver, type EmailMessage } from '@wikistead/hooks'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { SESSION_COOKIE, createSession } from '../auth/session.js'
import { hashPassword } from '../auth/password-hash.js'
import { enrolUnderSeatCap } from '../auth/invites.js'
import { acquireTenantDb, registry } from '../db/index.js'
import { mintEmailProof } from '../auth/email-proof.js'
import { mintPasswordSetup } from '../auth/password-reset.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)

const sent: EmailMessage[] = []
registerEmailDriver({ send: async (m) => { sent.push(m) } })

let app: FastifyInstance
let valkey: IORedis
let A: PrivateTenant, B: PrivateTenant

const asTenant = (p: PrivateTenant): Tenant => ({ id: p.id, slug: p.slug, plan: 'business', isolation: 'logical', seatQuantity: null })

interface Person { sub: string; email: string }
let seq = 0
const person = (n: string): Person => ({ sub: `oidc_delproof-${n}-${STAMP}-${++seq}`, email: `pdelproof-${n}-${STAMP}-${seq}@mail.test` })

async function enrol(t: PrivateTenant, p: Person, opts: { password?: boolean } = {}): Promise<void> {
  const db = await acquireTenantDb(asTenant(t))
  try {
    await db.tx((tx) => enrolUnderSeatCap(tx, fgaClient, { id: t.id, plan: 'business', seatQuantity: null }, { sub: p.sub, email: p.email }, 'member', 'invite', opts.password ? 'local' : 'oidc'))
    if (opts.password) {
      await db.sql`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
                   VALUES (${t.id}, ${p.sub}, ${`${t.slug}-${p.email}`}, ${await hashPassword('correct horse battery staple delproof')})`
    }
  } finally { await db.release() }
}

const cookieFor = async (t: PrivateTenant, p: Person) =>
  `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: t.id, sub: p.sub, email: p.email, door: 'federated' })}`

const call = (t: PrivateTenant, method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) =>
  app.inject({ method, url, headers: { host: t.H.host, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, payload: body === undefined ? undefined : JSON.stringify(body) })

const scheduledAt = async (t: PrivateTenant, p: Person) =>
  (await admin<{ deletion_requested_at: Date | null }[]>`
    SELECT deletion_requested_at FROM members WHERE tenant_id = ${t.id} AND sub = ${p.sub}`)[0]!.deletion_requested_at

const mint = async (t: PrivateTenant, p: Person, purpose: 'account_deletion' | 'data_export' = 'account_deletion') => {
  const db = await acquireTenantDb(asTenant(t))
  try { return await mintEmailProof(db, t.id, p.sub, purpose) } finally { await db.release() }
}

/** Posts a link token in `p`'s session, after clearing the attempt lockout. */
const deleteWith = async (t: PrivateTenant, p: Person, emailToken: unknown, cookie?: string) => {
  await valkey.del(`factor:try:${t.id}:${p.sub}`, `factor:lock:${t.id}:${p.sub}`)
  return call(t, 'POST', '/me/deletion', { cookie: cookie ?? await cookieFor(t, p) }, { emailToken })
}

const tokenFromMail = (m: EmailMessage): string => {
  const match = m.text.match(/deletion_token=([A-Za-z0-9_%-]+)/)
  if (!match) throw new Error('no link in the mail')
  return decodeURIComponent(match[1]!)
}

// F: federated, in A and B (the same subject in both). G: another federated member of A. P: holds a password.
// K: the colleague who keeps A from being a sole-member workspace (dev-user is A's admin).
const F = person('f'), G = person('g'), P = person('p'), K = person('k')

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  valkey = new IORedis(TEST_VALKEY_URL)
  A = await privateTenant(admin, 'tdelproofa')
  B = await privateTenant(admin, 'tdelproofb')
  for (const p of [F, G, K]) await enrol(A, p)
  await enrol(A, P, { password: true })
  await enrol(B, F)
  await enrol(B, K)
}, 60_000)

afterAll(async () => {
  for (const t of [A, B]) {
    await admin`DELETE FROM member_email_proofs WHERE tenant_id = ${t.id}`.catch(() => {})
    await admin`DELETE FROM password_resets WHERE tenant_id = ${t.id}`.catch(() => {})
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${t.id} AND member_sub LIKE 'oidc_delproof-%'`.catch(() => {})
    await admin`DELETE FROM members WHERE tenant_id = ${t.id} AND sub LIKE 'oidc_delproof-%'`.catch(() => {})
    registry.forget(t as never)
  }
  await app.close(); valkey.disconnect(); await admin.end(); await pool.end()
}, 60_000)

describe('the mailed link is offered only to the member with no other proof', () => {
  it('GET /me/deletion sets proofByEmail for a federated member but not a password holder', async () => {
    expect((await call(A, 'GET', '/me/deletion', { cookie: await cookieFor(A, F) })).json()).toMatchObject({ scheduled: false, proofByEmail: true })
    expect((await call(A, 'GET', '/me/deletion', { cookie: await cookieFor(A, P) })).json()).toMatchObject({ proofByEmail: false })
  })

  it('a member with a password is refused a link (409 reauth_available), and nothing is mailed', async () => {
    const before = sent.length
    const res = await call(A, 'POST', '/me/deletion/link', { cookie: await cookieFor(A, P) })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json().code).toBe('reauth_available')
    expect(sent.length).toBe(before)
  })

  it('a member with a password cannot use a link instead', async () => {
    const token = await mint(A, P)
    const res = await deleteWith(A, P, token)
    expect(res.statusCode, res.body).toBe(401)
    expect(res.json().code).toBe('reauth_required')
    expect(await scheduledAt(A, P)).toBeNull()
  })
})

describe('a link is valid for one person, workspace and purpose, once', () => {
  it('a session alone is refused, and so is an empty or malformed token', async () => {
    for (const t of [undefined, '', 'wep_short', 42]) {
      const res = t === undefined
        ? await call(A, 'POST', '/me/deletion', { cookie: await cookieFor(A, F) }, {})
        : await deleteWith(A, F, t)
      expect(res.statusCode, String(t)).toBe(401)
    }
    expect(await scheduledAt(A, F)).toBeNull()
  })

  it('another member\'s link is refused in the caller\'s session, and stays live for its owner', async () => {
    const gsLink = await mint(A, G)
    const res = await deleteWith(A, F, gsLink)
    expect(res.statusCode, res.body).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()
    expect(await scheduledAt(A, G)).toBeNull()
    const live = await admin<{ used_at: Date | null }[]>`
      SELECT used_at FROM member_email_proofs WHERE tenant_id = ${A.id} AND member_sub = ${G.sub} ORDER BY created_at DESC LIMIT 1`
    expect(live[0]!.used_at, 'G\'s link was not used up').toBeNull()
  })

  it('a link minted in another workspace, for the same subject, is refused here', async () => {
    const inB = await mint(B, F)
    const res = await deleteWith(A, F, inB)
    expect(res.statusCode, res.body).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()
    expect(await scheduledAt(B, F)).toBeNull()
  })

  it('an expired link is refused', async () => {
    const token = await mint(A, F)
    await admin`UPDATE member_email_proofs SET expires_at = now() - interval '1 second'
                 WHERE tenant_id = ${A.id} AND member_sub = ${F.sub} AND used_at IS NULL`
    const res = await deleteWith(A, F, token)
    expect(res.statusCode, res.body).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()
  })

  it('a link minted for another purpose is refused, and so is a password-reset token', async () => {
    const exportLink = await mint(A, F, 'data_export')
    expect((await deleteWith(A, F, exportLink)).statusCode).toBe(401)
    const db = await acquireTenantDb(asTenant(A))
    const setup = await mintPasswordSetup(db, F.sub).finally(() => db.release())
    expect(setup, 'a password-setup token was minted for F').not.toBeNull()
    expect((await deleteWith(A, F, setup!.token)).statusCode).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()
    await admin`DELETE FROM password_resets WHERE tenant_id = ${A.id} AND member_sub = ${F.sub}`
  })

  it('a newer link spends the older one', async () => {
    const older = await mint(A, F)
    await mint(A, F)
    expect((await deleteWith(A, F, older)).statusCode).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()
  })
})

describe('requesting and using the link', () => {
  it('mails the link to the address on record, schedules with it, and the link works only once', async () => {
    const before = sent.length
    const asked = await call(A, 'POST', '/me/deletion/link', { cookie: await cookieFor(A, F) })
    expect(asked.statusCode, asked.body).toBe(202)
    expect(asked.json()).toMatchObject({ sent: true, expiresInMinutes: 30 })
    expect(sent.length).toBe(before + 1)
    const mail = sent[sent.length - 1]!
    expect(mail.to).toBe(F.email)
    expect(mail.text).toContain('/settings/account?deletion_token=wep_')
    const token = tokenFromMail(mail)

    // Without a session the request is refused before the token is read.
    const anonymous = await call(A, 'POST', '/me/deletion', {}, { emailToken: token })
    expect(anonymous.statusCode).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()

    const res = await deleteWith(A, F, token)
    expect(res.statusCode, res.body).toBe(202)
    expect(res.json()).toMatchObject({ scheduled: true })
    expect(await scheduledAt(A, F)).not.toBeNull()
    expect(await scheduledAt(B, F), 'the same subject in another workspace is untouched').toBeNull()

    // Cancel the request, then reuse the link.
    await admin`UPDATE members SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE tenant_id = ${A.id} AND sub = ${F.sub}`
    const again = await deleteWith(A, F, token)
    expect(again.statusCode, again.body).toBe(401)
    expect(await scheduledAt(A, F)).toBeNull()
  })

  it('a sole-member refusal does not use up the link', async () => {
    const S = await privateTenant(admin, 'tdelproofs')
    const Q = person('q')
    try {
      await enrol(S, Q)
      await admin`DELETE FROM members WHERE tenant_id = ${S.id} AND sub = 'dev-user'`
      const token = await mint(S, Q)
      const first = await deleteWith(S, Q, token)
      expect(first.statusCode, first.body).toBe(409)
      expect(first.json().code).toBe('sole_member')
      const [row] = await admin<{ used_at: Date | null }[]>`SELECT used_at FROM member_email_proofs WHERE tenant_id = ${S.id} AND member_sub = ${Q.sub}`
      expect(row!.used_at).toBeNull()
    } finally {
      await admin`DELETE FROM member_email_proofs WHERE tenant_id = ${S.id}`.catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${S.id} AND sub = ${Q.sub}`.catch(() => {})
      registry.forget(S as never)
    }
  })
})
