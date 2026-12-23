// Proof is per factor: a TOTP code must not remove a passkey, or one stolen factor could strip the other.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor, listFactors } from '../auth/second-factors.js'
import { storePasskey, takeChallenge } from '../auth/passkeys.js'
import { generateTotpSecret, totpCode } from '../auth/totp.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { fgaClient } from '@wikistead/authz'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const STAMP = Date.now().toString(36)
// A member of this file's own: factor rows, the challenge slot and the failure lock are keyed per
// (tenant, sub), so sharing `dev-user` would let parallel files interfere.
const SELF = `pkremove-self-${STAMP}`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let db: TenantDb
let AUTH: { host: string; cookie: string }
let H: { host: string; cookie: string; 'content-type': string }

const del = (id: string, query = '') =>
  app.inject({ method: 'DELETE', url: `/me/factors/${id}${query}`, headers: AUTH })

beforeAll(async () => {
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  // A real cookie session, since the dev bearer is `dev-user`. The principal needs a seat and tuple.
  await seatMembers(adminPool, TENANT, [SELF])
  await ensureMembers(TENANT, [SELF])
  AUTH = { host: 'dev.localhost', cookie: `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId: TENANT, sub: SELF, role: 'member' })}` }
  H = { ...AUTH, 'content-type': 'application/json' }
}, 180_000)

beforeEach(async () => {
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = ${SELF}`.catch(() => {})
  await app.valkey.del(
    `factor:try:${TENANT}:${SELF}`, `factor:lock:${TENANT}:${SELF}`, `passkeychal:${TENANT}:${SELF}`,
  ).catch(() => {})
})

afterAll(async () => {
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = ${SELF}`.catch(() => {})
  const { deleteTuples } = await import('@wikistead/authz')
  await deleteTuples(fgaClient, memberTuples(TENANT, [SELF])).catch(() => {})
  await unseatMembers(adminPool, TENANT, [SELF])
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

/** A confirmed passkey belonging to this file's own member. */
async function givePasskey(credentialId: string): Promise<string> {
  const { factorId } = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: SELF, label: 'key' })
  await storePasskey(db, {
    tenantId: TENANT, factorId,
    passkey: { credentialId, publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: 'dev.localhost' },
  })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
  return factorId
}

describe('a confirmed passkey can be removed', () => {
  it('asks for a passkey assertion, not for a code', async () => {
    // `totpSecretFor` returns null for a passkey, so a code check would always refuse.
    const factorId = await givePasskey(`rm-${STAMP}`)
    // A second key, so that a challenge offering every key would be caught.
    await givePasskey(`spare-${STAMP}`)

    const opts = await app.inject({ method: 'POST', url: `/me/factors/${factorId}/remove-challenge`, headers: H, payload: '{}' })
    expect(opts.statusCode, opts.body).toBe(200)
    const { options } = opts.json() as { options: { challenge: string; allowCredentials: { id: string }[] } }
    expect(options.allowCredentials.map((c) => c.id), 'the key being given up, and only it')
      .toEqual([`rm-${STAMP}`])
  }, 120_000)

  it('a TOTP code does not remove a passkey', async () => {
    const secret = generateTotpSecret()
    const totp = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: SELF, secret })
    await confirmFactor(db, totp.factorId, { skip: 'test fixture' })
    const passkeyId = await givePasskey(`crossed-${STAMP}`)

    const res = await del(passkeyId, `?code=${totpCode(secret, Date.now())}`)
    expect(res.statusCode, res.body).toBe(400)
    expect((await listFactors(db, SELF)).map((f) => f.id), 'both are still there').toContain(passkeyId)
  }, 120_000)

  it('a passkey assertion does not remove a TOTP factor', async () => {
    const secret = generateTotpSecret()
    const totp = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: SELF, secret })
    await confirmFactor(db, totp.factorId, { skip: 'test fixture' })
    await givePasskey(`other-${STAMP}`)

    // A TOTP factor has no challenge route: asking for one is a 400.
    const opts = await app.inject({
      method: 'POST', url: `/me/factors/${totp.factorId}/remove-challenge`, headers: H, payload: '{}',
    })
    expect(opts.statusCode, opts.body).toBe(400)
  }, 120_000)

  it('an unconfirmed passkey still goes without proving anything', async () => {
    // Requiring a key that was never finished would make an abandoned enrolment permanent.
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: SELF })
    expect((await del(factorId)).statusCode).toBe(204)
  }, 120_000)

  it('the challenge is one-shot', async () => {
    const factorId = await givePasskey(`once-${STAMP}`)
    await app.inject({ method: 'POST', url: `/me/factors/${factorId}/remove-challenge`, headers: H, payload: '{}' })
    // A malformed assertion still spends the challenge.
    const first = await del(factorId, `?passkey=${encodeURIComponent(JSON.stringify({ id: `once-${STAMP}` }))}`)
    expect(first.statusCode).toBe(400)
    const second = await del(factorId, `?passkey=${encodeURIComponent(JSON.stringify({ id: `once-${STAMP}` }))}`)
    expect(second.statusCode, 'and the challenge is gone').toBe(400)
    expect(await app.valkey.get(`passkeychal:${TENANT}:${SELF}`), 'nothing live is left').toBeNull()
  }, 120_000)

  it('somebody else\'s passkey is not addressable', async () => {
    const otherSub = `pkremove-other-${STAMP}`
    await adminPool`
      INSERT INTO members (tenant_id, sub, email, role)
      VALUES (${TENANT}, ${otherSub}, ${`${otherSub}@e2e.test`}, 'member') ON CONFLICT DO NOTHING`
    const [row] = await adminPool<{ id: string }[]>`
      INSERT INTO member_factors (tenant_id, member_sub, kind, confirmed_at)
      VALUES (${TENANT}, ${otherSub}, 'passkey', now()) RETURNING id`

    const opts = await app.inject({
      method: 'POST', url: `/me/factors/${row!.id}/remove-challenge`, headers: H, payload: '{}',
    })
    expect(opts.statusCode, 'another member\'s passkey looks nonexistent').toBe(404)

    await adminPool`DELETE FROM member_factors WHERE member_sub = ${otherSub}`
    await adminPool`DELETE FROM members WHERE sub = ${otherSub}`
  }, 120_000)

  it('a pending passkey cannot be confirmed through the code route', async () => {
    // The confirm route must check the factor kind, not only that it is pending.
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: SELF })
    const res = await app.inject({
      method: 'POST', url: `/me/factors/${factorId}/confirm`, headers: H, payload: JSON.stringify({ code: '123456' }),
    })
    expect(res.statusCode, res.body).toBe(404)
    expect(res.json<{ code: string }>().code, 'not reported as a wrong code').toBe('factor_not_pending')
  }, 120_000)

  it('removal and registration share one challenge store', async () => {
    const factorId = await givePasskey('cred-challenge-store')

    const issued = await app.inject({ method: 'POST', url: `/me/factors/${factorId}/remove-challenge`, headers: H, payload: '{}' })
    expect(issued.statusCode, issued.body).toBe(200)
    const offered = issued.json<{ options: { challenge: string } }>().options.challenge

    const banked = await takeChallenge(app.valkey, TENANT, SELF)
    expect(banked, 'the same store, the same challenge').toBe(offered)
    // Taking it consumes it.
    expect(await takeChallenge(app.valkey, TENANT, SELF), 'taken once').toBeNull()
  }, 120_000)

  it('the options name the credential in the shape WebAuthn accepts', async () => {
    // `navigator.credentials.get` rejects allowed credentials without `type: 'public-key'`.
    const factorId = await givePasskey('cred-options-shape')

    const issued = await app.inject({ method: 'POST', url: `/me/factors/${factorId}/remove-challenge`, headers: H, payload: '{}' })
    const options = issued.json<{ options: { rpId?: string; allowCredentials?: { id: string; type?: string }[] } }>().options
    expect(options.allowCredentials?.length, 'the one key being given up').toBe(1)
    expect(options.allowCredentials?.[0]?.type, "every allowed credential says what it is").toBe('public-key')
    expect(options.rpId, 'and the RP the browser will check against').toBe('dev.localhost')
  }, 120_000)
})
