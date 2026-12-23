// Verifying a custom domain invalidates passkeys and ends sessions, so it must be refused until
// acknowledged, and refused outright when the workspace requires passkeys.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { storePasskey } from '../auth/passkeys.js'
import { startPasskeyEnrolment, confirmFactor } from '../auth/second-factors.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant: these tests delete factor rows and add a custom domain.
let TENANT: string
let HOST: string
let pt: PrivateTenant
const STAMP = Date.now().toString(36)
const DOMAIN = `wiki-domain-${STAMP}.example`
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let AUTH: { host: string; authorization: string }
let H: { host: string; authorization: string; 'content-type': string }

let app: FastifyInstance
let db: TenantDb

const verify = (body?: unknown) =>
  app.inject({ method: 'POST', url: `/admin/custom-domains/${DOMAIN}/verify`, headers: H, payload: JSON.stringify(body ?? {}) })

beforeAll(async () => {
  pt = await privateTenant(adminPool, 'tdom')
  TENANT = pt.id
  HOST = `${pt.slug}.localhost`
  AUTH = pt.AUTH
  H = pt.H
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 180_000)

beforeEach(async () => {
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {})
  await adminPool`DELETE FROM custom_domains WHERE domain = ${DOMAIN}`.catch(() => {})
  await adminPool`
    INSERT INTO custom_domains (tenant_id, domain, verification_token, status)
    VALUES (${TENANT}, ${DOMAIN}, ${`tok-${STAMP}`}, 'pending')`
})

afterAll(async () => {
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {})
  await adminPool`DELETE FROM custom_domains WHERE domain = ${DOMAIN}`.catch(() => {})
  await pt.dispose()
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

/** A confirmed passkey for the current host, which the move would strand. */
async function givePasskey(credentialId: string, rpId = HOST): Promise<void> {
  const { factorId } = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
  await storePasskey(db, {
    tenantId: TENANT, factorId,
    passkey: { credentialId, publicKey: 'pk', signCount: 0, transports: [], rpId },
  })
  await confirmFactor(db, factorId, { skip: 'test fixture' })
}

describe('a move that would strand passkeys is refused until acknowledged', () => {
  it('names how many, and does not verify', async () => {
    await givePasskey(`strand-${STAMP}`)
    const res = await verify()
    expect(res.statusCode, res.body).toBe(409)
    const body = res.json() as { code: string; passkeysStranded: number; error: string }
    expect(body.code).toBe('passkeys_would_be_lost')
    expect(body.passkeysStranded, 'the response gives the count').toBe(1)
    expect(body.error, 'and why, not just that').toMatch(/enrol again/i)

    const [row] = await adminPool<{ status: string }[]>`SELECT status FROM custom_domains WHERE domain = ${DOMAIN}`
    expect(row!.status, 'nothing was committed').toBe('pending')
  }, 120_000)

  // The domain is made up, so DNS verification fails with 400. These check only that the 409 gate passed.
  const passedTheGate = (status: number) => status !== 409

  it('passes the gate once acknowledged', async () => {
    await givePasskey(`ack-${STAMP}`)
    const res = await verify({ acknowledgePasskeyLoss: true })
    expect(passedTheGate(res.statusCode), `${res.statusCode}: past the passkey gate`).toBe(true)
    // DNS is what stops it now.
    expect(res.statusCode).toBe(400)
  }, 120_000)

  // Verification also ends every member session, so it still asks when no passkey is at stake, with a
  // different code.
  it('asks about sessions (not passkeys) when there is nothing to lose there', async () => {
    const res = await verify()
    expect(res.statusCode, res.body).toBe(409)
    const body = res.json() as { code: string; passkeysStranded: number }
    expect(body.code).toBe('sessions_would_be_lost')
    expect(body.passkeysStranded, 'still reported, still zero').toBe(0)
    expect(passedTheGate((await verify({ acknowledgePasskeyLoss: true })).statusCode), 'acknowledged, same flag').toBe(true)
  }, 120_000)

  it('asks about sessions when passkeys were made for that domain', async () => {
    await givePasskey(`already-${STAMP}`, DOMAIN)
    const res = await verify()
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('sessions_would_be_lost')
    expect(passedTheGate((await verify({ acknowledgePasskeyLoss: true })).statusCode)).toBe(true)
  }, 120_000)

  it('an unfinished enrolment is not a passkey loss, but sessions still end', async () => {
    const { factorId } = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
    await storePasskey(db, {
      tenantId: TENANT, factorId,
      // rpId = the request host, so only the pending state differs.
      passkey: { credentialId: `pending-${STAMP}`, publicKey: 'pk', signCount: 0, transports: [], rpId: HOST },
    })
    const res = await verify()
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('sessions_would_be_lost')
    expect(passedTheGate((await verify({ acknowledgePasskeyLoss: true })).statusCode)).toBe(true)
  }, 120_000)
})

describe('the domain list carries the count too', () => {
  it('so a screen can warn before verifying', async () => {
    await givePasskey(`list-${STAMP}`)
    const res = await app.inject({ method: 'GET', url: '/admin/custom-domains', headers: AUTH })
    // Each row in `domains` carries the count the verify button reads.
    const mine = (res.json() as { domains: { domain: string; passkeysStranded?: number }[] }).domains
      .find((d) => d.domain === DOMAIN)
    expect(mine?.passkeysStranded, 'the same number the refusal would give').toBe(1)
  }, 120_000)
})

// Under `passkey`, moving would lock out every member: old keys stop working and nobody can sign in to
// enrol new ones. The move is refused outright, with no option to acknowledge and proceed.
describe('a move that would lock everyone out is refused', () => {
  const setStance = (kinds: string) => adminPool`
    INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds)
    VALUES (${TENANT}, ${kinds !== 'off'}, ${kinds})
    ON CONFLICT (tenant_id) DO UPDATE
      SET second_factor_required = ${kinds !== 'off'}, second_factor_kinds = ${kinds}`

  afterAll(async () => {
    await adminPool`
      UPDATE tenant_login_prefs SET second_factor_required = FALSE, second_factor_kinds = 'off'
      WHERE tenant_id = ${TENANT}`.catch(() => {})
  })

  it('the acknowledgement does not get through it', async () => {
    // Sent with the flag to check that acknowledging does not bypass this refusal.
    await givePasskey(`cred-dom-${STAMP}`)
    await setStance('passkey')
    const res = await verify({ acknowledgePasskeyLoss: true })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('passkey_stance_blocks_move')

    const [row] = await adminPool<{ status: string }[]>`SELECT status FROM custom_domains WHERE domain = ${DOMAIN}`
    expect(row?.status, 'and the domain is still pending').toBe('pending')
  }, 120_000)

  it('the same move passes once the workspace accepts either kind', async () => {
    // This is the way out the refusal names. DNS stops it next, as above.
    await givePasskey(`cred-domb-${STAMP}`)
    await setStance('any')
    const res = await verify({ acknowledgePasskeyLoss: true })
    expect(res.statusCode, `${res.statusCode}: past the policy check :: ${res.body}`).not.toBe(409)
    expect(res.statusCode, 'DNS verification fails next').toBe(400)
  }, 120_000)

  it('`totp` does not block it either', async () => {
    await givePasskey(`cred-domc-${STAMP}`)
    await setStance('totp')
    expect((await verify({ acknowledgePasskeyLoss: true })).statusCode).not.toBe(409)
  }, 120_000)

  it('refuses even when nobody has enrolled a key yet', async () => {
    // The refusal must not depend on the count: members would otherwise enrol at the old host
    // after the move was accepted.
    await setStance('passkey') // no `givePasskey`
    const res = await verify({ acknowledgePasskeyLoss: true })
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json<{ code: string }>().code).toBe('passkey_stance_blocks_move')
  }, 120_000)

  it('`off` does not block it', async () => {
    // `off` still allows enrolment, so set it explicitly and do not rely on the fixture.
    await givePasskey(`cred-domd-${STAMP}`)
    await setStance('off')
    expect((await verify({ acknowledgePasskeyLoss: true })).statusCode,
      'a workspace requiring no second factor was stopped from moving').not.toBe(409)
  }, 120_000)
})
