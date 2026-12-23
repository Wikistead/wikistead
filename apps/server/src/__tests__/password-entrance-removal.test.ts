// Revoking the SSO-required exemption is not enough, because a lapsed requirement admits every
// credential holder.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
const FED = `pwremove-fed-${STAMP}`    // arrived through a connection: removing the password leaves a way in
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token', 'content-type': 'application/json' }
const H_NO_BODY = { host: 'dev.localhost', authorization: 'Bearer dev-token' }

let app: FastifyInstance
// The SSO-floor cases read tenant-wide facts, so they use a private tenant.
let own: PrivateTenant
const OWN_FED = 'pwfloor-fed'      // the exempt member whose credential is removed
const OWN_OTHER = 'pwfloor-other'  // a second exempt member, added to flip the answer on purpose
// `memberHasAnotherWayIn` reads every connection in the tenant. LOCAL means "no connection admits this
// sub", which other files writing `tenant_oidc` on `tenant_dev` could change, so it lives here too.
const LOCAL = 'pwfloor-local' // password-born: the password is the way in

const giveCredential = async (sub: string) =>
  admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
        VALUES (${TENANT}, ${sub}, ${`${sub}@fixture.test`}, 'x')
        ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = 'x'`
const credentialCount = async (sub: string) =>
  Number((await admin<{ n: string }[]>`SELECT count(*)::text AS n FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = ${sub}`)[0]!.n)

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await seatMembers(admin, TENANT, [FED])
  await admin`UPDATE members SET identity_source = 'oidc' WHERE tenant_id = ${TENANT} AND sub = ${FED}`
  // FED counts as connection-based through a stored link. `connection_id` has no foreign key, so a
  // fixture string is a valid link.
  await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
              VALUES (${TENANT}, ${`pwremove-conn-${STAMP}`}, ${`pwremove-ext-${STAMP}`}, ${FED})
              ON CONFLICT DO NOTHING`

  own = await privateTenant(admin, 'pwfloor')
  await admin`INSERT INTO members (tenant_id, sub, email, role, identity_source)
              VALUES (${own.id}, ${LOCAL}, ${`${LOCAL}@pwfloor.test`}, 'member', 'local')
              ON CONFLICT (tenant_id, sub) DO UPDATE SET identity_source = 'local'`
  for (const sub of [OWN_FED, OWN_OTHER]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role, identity_source)
                VALUES (${own.id}, ${sub}, ${`${sub}@pwfloor.test`}, 'member', 'oidc')
                ON CONFLICT (tenant_id, sub) DO UPDATE SET identity_source = 'oidc'`
    // Each member needs another way in, or the "last way in" check refuses before the floor check runs.
    await admin`INSERT INTO member_identities (tenant_id, connection_id, external_subject, member_sub)
                VALUES (${own.id}, ${`pwfloor-conn-${sub}`}, ${`pwfloor-ext-${sub}`}, ${sub})
                ON CONFLICT DO NOTHING`
  }
}, 120_000)

afterAll(async () => {
  for (const sub of [FED]) {
    await admin`DELETE FROM password_resets WHERE tenant_id = ${TENANT} AND member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${TENANT} AND member_sub = ${sub}`.catch(() => {})
    await admin`DELETE FROM member_identities WHERE tenant_id = ${TENANT} AND member_sub = ${sub}`.catch(() => {})
  }
  await unseatMembers(admin, TENANT, [FED])
  await admin`UPDATE tenant_login_prefs SET sso_required = false WHERE tenant_id = ${TENANT}`.catch(() => {})
  await own?.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

const remove = (sub: string) =>
  app.inject({ method: 'DELETE', url: `/members/${sub}/password-setup`, headers: H_NO_BODY })

describe('the password entrance can be taken back', () => {
  it('removes the credential', async () => {
    await giveCredential(FED)
    const res = await remove(FED)
    expect(res.statusCode, res.body).toBe(200)
    expect(await credentialCount(FED), 'the credential is gone').toBe(0)
  })

  it('also removes pending setup tokens', async () => {
    // Completing a setup token inserts the credential when none exists (password-reset.ts).
    await giveCredential(FED)
    await admin`INSERT INTO password_resets (tenant_id, member_sub, token_hash, expires_at)
                VALUES (${TENANT}, ${FED}, ${`h-${STAMP}`}, now() + interval '1 hour')`
    expect((await remove(FED)).statusCode).toBe(200)
    const [{ n }] = await admin<{ n: string }[]>`
      SELECT count(*)::text AS n FROM password_resets WHERE tenant_id = ${TENANT} AND member_sub = ${FED}`
    expect(Number(n), 'a pending setup token would restore what was just removed').toBe(0)
  })

  it('refuses when the password is the only way this person signs in', async () => {
    // This is about the member: a `wlocal_` member on an OIDC tenant has no other way in.
    // Suspension is the operation for stopping someone signing in. Uses the private tenant.
    await ownCredential(LOCAL)
    const res = await ownRemove(LOCAL)
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json()).toMatchObject({ code: 'last_way_in' })
    const [{ n }] = await admin<{ n: string }[]>`
      SELECT count(*)::text AS n FROM local_credentials WHERE tenant_id = ${own.id} AND member_sub = ${LOCAL}`
    expect(Number(n), 'and nothing was removed').toBe(1)
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${own.id} AND member_sub = ${LOCAL}`
  })

  // The guard reads two tenant-wide facts, the `sso_required` row and whether another exempt admin
  // holds a credential, so these cases use a private tenant.
  const ownRemove = (sub: string) =>
    app.inject({ method: 'DELETE', url: `/members/${sub}/password-setup`, headers: own.AUTH })
  const ownCredential = async (sub: string) =>
    admin`INSERT INTO local_credentials (tenant_id, member_sub, identifier, password_hash)
          VALUES (${own.id}, ${sub}, ${`${sub}@pwfloor.test`}, 'x')
          ON CONFLICT (tenant_id, member_sub) DO UPDATE SET password_hash = 'x'`
  const ownExempt = (sub: string) =>
    admin`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${own.id}, ${sub}, 'dev-user')
          ON CONFLICT DO NOTHING`
  const ownStance = (on: boolean) =>
    admin`UPDATE tenant_login_prefs SET sso_required = ${on} WHERE tenant_id = ${own.id}`

  it('refuses to empty the SSO-required floor from the credential side', async () => {
    // The route removes the credential and leaves the exemption, so it must check the SSO floor itself.
    await ownCredential(OWN_FED)
    await ownExempt(OWN_FED)
    await ownStance(true)
    const res = await ownRemove(OWN_FED)
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json()).toMatchObject({ code: 'sso_exemption_required' })
    const [{ n }] = await admin<{ n: string }[]>`
      SELECT count(*)::text AS n FROM local_credentials WHERE tenant_id = ${own.id} AND member_sub = ${OWN_FED}`
    expect(Number(n), 'the refused removal removed the credential').toBe(1)
  })

  it('allows the removal when the stance is off', async () => {
    await ownCredential(OWN_FED)
    await ownExempt(OWN_FED)
    await ownStance(false)
    try {
      expect((await ownRemove(OWN_FED)).statusCode, 'the floor applies only while the stance is on').toBe(200)
    } finally {
      await ownStance(true)
    }
  })

  it('allows the removal when another exempt admin holds a credential', async () => {
    // Only an admin counts: an exempt ordinary member cannot administer anything during an IdP outage.
    await ownCredential(OWN_FED)
    await ownExempt(OWN_FED)
    await ownStance(true)
    await ownCredential(OWN_OTHER)
    await ownExempt(OWN_OTHER)
    await admin`UPDATE members SET role = 'admin' WHERE tenant_id = ${own.id} AND sub = ${OWN_OTHER}`
    try {
      expect((await ownRemove(OWN_FED)).statusCode, 'another exempt admin still holds a credential').toBe(200)
    } finally {
      await admin`UPDATE members SET role = 'member' WHERE tenant_id = ${own.id} AND sub = ${OWN_OTHER}`
      await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${own.id} AND member_sub = ${OWN_OTHER}`
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${own.id} AND member_sub = ${OWN_OTHER}`
    }
  })

  it('refuses when only an exempt ordinary member holds another credential', async () => {
    await ownCredential(OWN_FED)
    await ownExempt(OWN_FED)
    await ownStance(true)
    await ownCredential(OWN_OTHER)
    await ownExempt(OWN_OTHER)
    try {
      const res = await ownRemove(OWN_FED)
      expect(res.statusCode, 'an exempt plain member does not satisfy the floor').toBe(409)
      expect(res.json().code).toBe('sso_exemption_required')
    } finally {
      await admin`DELETE FROM sso_exemptions WHERE tenant_id = ${own.id} AND member_sub = ${OWN_OTHER}`
      await admin`DELETE FROM local_credentials WHERE tenant_id = ${own.id} AND member_sub = ${OWN_OTHER}`
    }
  })

  it('answers 404 for a member with no entrance, and for no member at all', async () => {
    await admin`DELETE FROM local_credentials WHERE tenant_id = ${TENANT} AND member_sub = ${FED}`
    expect((await remove(FED)).statusCode, 'nothing to remove').toBe(404)
    expect((await remove('pwremove-nobody')).statusCode, 'no such member').toBe(404)
  })

  it('is admin-only', async () => {
    const res = await app.inject({
      method: 'DELETE', url: `/members/${FED}/password-setup`,
      headers: { host: 'dev.localhost' },
    })
    expect(res.statusCode, 'an unauthenticated caller cannot remove an entrance').toBeGreaterThanOrEqual(401)
  })
})
