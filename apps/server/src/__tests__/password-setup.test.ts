// The credential binds to the member's existing sub (a password invite would create a second identity).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { completePasswordReset } from '../auth/password-reset.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const STAMP = Date.now().toString(36)
// an IdP-derived sub on purpose: the reserved prefix marks a connection-created identity
const SUB = `wc0000ffff_pwsetup-${STAMP}`
const EMAIL = `pwsetup-${STAMP}@e2e.test`
// no content-type: this POST carries no body, and Fastify refuses an empty one when json is declared
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance
let db: TenantDb

const setLocalLogin = (on: boolean) =>
  db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${TENANT}, ${on})
         ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}`
const members = async (): Promise<number> =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM members
    WHERE tenant_id = ${TENANT} AND lower(email) = ${EMAIL}`)[0]!.n)
const creds = async (): Promise<{ member_sub: string }[]> =>
  admin<{ member_sub: string }[]>`SELECT member_sub FROM local_credentials WHERE identifier = ${EMAIL}`

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  await setLocalLogin(true)
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${SUB}, ${EMAIL}, 'member')
              ON CONFLICT (tenant_id, sub) DO NOTHING`
}, 180_000)

afterAll(async () => {
  await setLocalLogin(false).catch(() => {})
  await admin`DELETE FROM local_credentials WHERE member_sub = ${SUB}`.catch(() => {})
  await admin`DELETE FROM password_resets WHERE member_sub = ${SUB}`.catch(() => {})
  await admin`DELETE FROM members WHERE sub = ${SUB}`.catch(() => {})
  await db.release(); await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('adding a password to an existing member', () => {
  it('an admin can issue it for an IdP-derived member, and it binds to their existing sub', async () => {
    expect(await members(), 'one person before').toBe(1)
    const res = await app.inject({ method: 'POST', url: `/members/${encodeURIComponent(SUB)}/password-setup`, headers: H })
    expect(res.statusCode, res.body).toBe(201)
    const { setupUrl } = res.json() as { setupUrl: string }
    const token = new URL(setupUrl).searchParams.get('token')!
    expect(token, 'the link carries a token').toMatch(/^pwr_/)

    const done = await completePasswordReset(db, { id: TENANT, plan: 'business' }, token, 'setup-flow-passphrase-1', { skip: 'test fixture' })
    expect(done?.memberSub, 'the credential binds to the sub they already had').toBe(SUB)
    expect((await creds()).map((c) => c.member_sub), 'one credential on that sub').toEqual([SUB])
    expect(await members(), 'and nobody was added').toBe(1)
  }, 180_000)

  // Refusing a second call would leave no way to help a member who forgot their password and cannot
  // receive mail, since the reset is delivered only by email.
  it('a second call issues a new link and marks it as a reissue', async () => {
    const res = await app.inject({ method: 'POST', url: `/members/${encodeURIComponent(SUB)}/password-setup`, headers: H })
    expect(res.statusCode, 'the admin can hand them a fresh link').toBe(201)
    const body = res.json() as { setupUrl?: string; reissue?: boolean }
    expect(body.reissue, 'and the answer distinguishes it from a grant').toBe(true)
    expect(body.setupUrl, 'same pwr_ token family').toMatch(/token=pwr_/)
  }, 120_000)

  it('with password sign-in switched off, no link can be issued', async () => {
    // A second member with no credential, so an existing password is not what refuses.
    const other = `${SUB}-b`
    const otherEmail = `b-${EMAIL}`
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${TENANT}, ${other}, ${otherEmail}, 'member')
                ON CONFLICT (tenant_id, sub) DO NOTHING`
    try {
      await setLocalLogin(false)
      const off = await app.inject({ method: 'POST', url: `/members/${encodeURIComponent(other)}/password-setup`, headers: H })
      expect(off.statusCode, 'refused like the invite').toBe(400)
      expect(off.json().code).toBe('local_login_disabled')
      await setLocalLogin(true)
      const on = await app.inject({ method: 'POST', url: `/members/${encodeURIComponent(other)}/password-setup`, headers: H })
      expect(on.statusCode, 'allowed again once passwords are on').toBe(201)
    } finally {
      await admin`DELETE FROM password_resets WHERE member_sub = ${other}`.catch(() => {})
      await admin`DELETE FROM members WHERE sub = ${other}`.catch(() => {})
      await setLocalLogin(true)
    }
  }, 120_000)
})
