// A change to how a member signs in and the end of their sessions are saved together. When the
// sessions cannot be ended, the request fails and the password, the factors or the policy stay as they were.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { Tenant } from '@wikistead/types'
import postgres from 'postgres'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { hashPassword, verifyPassword } from '../auth/password-hash.js'
import { mintPasswordReset } from '../auth/password-reset.js'
import { startTotpEnrolment, confirmFactor } from '../auth/second-factors.js'
import { generateTotpSecret } from '../auth/totp.js'
import { secondFactorRequired } from '../auth/factor-policy.js'
import { createSession } from '../auth/session.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { storedSession, whileDeletes } from './helpers/stored-sessions.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!, { max: 2 })
const STAMP = Date.now().toString(36)
const PASSWORD = 'a-perfectly-fine-passphrase'
const NEXT = 'the-next-passphrase-please'
const MEMBER = `wlocal_together-${STAMP}`
const EMAIL = `together-${STAMP}@e2e.test`

let pt: PrivateTenant
let app: FastifyInstance
let db: TenantDb
let here: string
let elsewhere: string

const tuple = () => [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${pt.id}` }]
const totp = async (sub: string): Promise<void> => {
  const { factorId } = await startTotpEnrolment(db, { tenantId: pt.id, memberSub: sub, secret: generateTotpSecret() })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
}
const asMember = () => ({ host: pt.H.host, 'content-type': 'application/json', cookie: `wks_sess=${here}` })
const passwordNow = async (): Promise<string | undefined> => {
  const [row] = await admin<{ password_hash: string }[]>`SELECT password_hash FROM local_credentials WHERE member_sub = ${MEMBER}`
  if (!row) return undefined
  return (await verifyPassword(PASSWORD, row.password_hash)) ? 'old' : 'new'
}
const factors = async (): Promise<number> =>
  (await admin<[{ n: number }]>`SELECT count(*)::int AS n FROM member_factors WHERE member_sub = ${MEMBER}`)[0].n
const deactivated = async (): Promise<boolean> =>
  (await admin<[{ off: boolean }]>`SELECT deactivated_at IS NOT NULL AS off FROM members WHERE sub = ${MEMBER}`)[0].off
const deletionRequested = async (): Promise<boolean> =>
  (await admin<[{ asked: boolean }]>`SELECT deletion_requested_at IS NOT NULL AS asked FROM members WHERE sub = ${MEMBER}`)[0].asked

beforeAll(async () => {
  pt = await privateTenant(admin, 'ttogether', { plan: 'business' })
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb({ id: pt.id, slug: pt.slug, plan: 'business', isolation: 'logical' } as Tenant)
}, 180_000)

beforeEach(async () => {
  await admin`DELETE FROM member_sessions WHERE tenant_id = ${pt.id}`
  await admin`UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off' WHERE tenant_id = ${pt.id}`
  await admin`DELETE FROM members WHERE tenant_id = ${pt.id} AND sub = ${MEMBER}`
  await admin`DELETE FROM member_factors WHERE tenant_id = ${pt.id}`
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${pt.id}, ${MEMBER}, ${EMAIL}, 'member')`
  await admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
              VALUES (${pt.id}, ${MEMBER}, ${EMAIL}, ${await hashPassword(PASSWORD)})`
  await writeTuples(fgaClient, tuple()).catch(() => {})
  const session = { tenantId: pt.id, sub: MEMBER, email: EMAIL, role: 'member', groups: [] }
  here = await createSession(session)
  elsewhere = await createSession(session)
}, 60_000)

afterAll(async () => {
  await deleteTuples(fgaClient, tuple()).catch(() => {})
  await db.release()
  await pt.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

interface Change {
  name: string
  prepare?: () => Promise<unknown>
  request: () => Promise<{ statusCode: number; body: string }>
  /** What the change writes, before and after it. */
  state: () => Promise<unknown>
  before: unknown
  after: unknown
}
let token = ''
const changes: Change[] = [
  {
    name: 'a password reset',
    prepare: async () => { token = (await mintPasswordReset(db, { plan: 'business' }, EMAIL))!.token },
    request: () => app.inject({
      method: 'POST', url: '/auth/local/reset', payload: { token, password: NEXT },
      headers: { host: pt.H.host, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    }),
    state: async () => {
      const [link] = await admin<[{ spent: boolean }]>`SELECT used_at IS NOT NULL AS spent FROM password_resets WHERE member_sub = ${MEMBER}`
      return { password: await passwordNow(), linkSpent: link.spent }
    },
    before: { password: 'old', linkSpent: false },
    after: { password: 'new', linkSpent: true },
  },
  {
    name: 'a password change',
    request: () => app.inject({
      method: 'POST', url: '/auth/local/password', headers: asMember(),
      payload: { currentPassword: PASSWORD, newPassword: NEXT },
    }),
    state: passwordNow, before: 'old', after: 'new',
  },
  {
    name: 'a reset of the own factors',
    prepare: () => totp(MEMBER),
    request: () => app.inject({ method: 'POST', url: '/me/factors/reset', headers: asMember(), payload: { password: PASSWORD } }),
    state: factors, before: 1, after: 0,
  },
  {
    name: 'a factor reset by an admin',
    prepare: () => totp(MEMBER),
    request: () => app.inject({ method: 'DELETE', url: `/members/${MEMBER}/factors`, headers: pt.AUTH }),
    state: factors, before: 1, after: 0,
  },
  {
    name: 'the removal of the password by an admin',
    // The member needs another way in.
    prepare: () => admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                         VALUES (${pt.id}, 'together-conn', ${`together-${STAMP}`}, ${MEMBER}) ON CONFLICT DO NOTHING`,
    request: () => app.inject({ method: 'DELETE', url: `/members/${MEMBER}/password-setup`, headers: pt.AUTH }),
    state: passwordNow, before: 'old', after: undefined,
  },
  {
    name: 'the removal of a member',
    request: () => app.inject({ method: 'DELETE', url: `/members/${MEMBER}`, headers: pt.AUTH }),
    state: async () => (await admin`SELECT 1 FROM members WHERE sub = ${MEMBER}`).length, before: 1, after: 0,
  },
  {
    name: 'the second-factor policy',
    prepare: () => totp('dev-user'), // the policy needs an admin who can meet it
    request: () => app.inject({ method: 'PATCH', url: '/admin/login-methods', headers: pt.H, payload: { secondFactorRequired: true } }),
    state: () => secondFactorRequired(db), before: false, after: true,
  },
  {
    name: 'a suspension',
    request: () => app.inject({ method: 'POST', url: `/members/${MEMBER}/suspend`, headers: pt.AUTH }),
    state: deactivated, before: false, after: true,
  },
  {
    name: 'a request to delete the account',
    request: () => app.inject({ method: 'POST', url: '/me/deletion', headers: asMember(), payload: { password: PASSWORD } }),
    state: deletionRequested, before: false, after: true,
  },
]

describe.each(changes)('$name', (c) => {
  it('ends the other sessions', async () => {
    await c.prepare?.()
    const res = await c.request()
    expect(res.statusCode, res.body).toBeLessThan(300)
    expect(await c.state()).toEqual(c.after)
    expect(await storedSession(elsewhere)).toBeNull()
  }, 60_000)

  it('is not saved when the sessions cannot be ended', async () => {
    await c.prepare?.()
    const res = await whileDeletes(admin, 'fails', MEMBER, c.request)
    expect(res.statusCode, res.body).toBe(500)
    expect(await c.state()).toEqual(c.before)
    for (const sid of [here, elsewhere]) expect(await storedSession(sid)).not.toBeNull()
  }, 60_000)
})
