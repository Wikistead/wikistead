// Registering a passkey: the RP ID comes from the request host, the challenge is one-shot, passkeys
// share a list with TOTP, and `excludeCredentials` names what the member already holds.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'
import { rpIdFromHost, originFromHost, takeChallenge, passkeysStrandedBy, storePasskey } from '../auth/passkeys.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { startPasskeyEnrolment, startTotpEnrolment, confirmFactor, listFactors } from '../auth/second-factors.js'
import { generateTotpSecret } from '../auth/totp.js'

const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
// A private tenant, since each test wipes dev-user's factor rows and challenge slot. Request-coupled
// assertions use HOST; the pure rpIdFromHost cases use literals.
let TENANT: string
let HOST: string
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
let AUTH: { host: string; authorization: string }
let H: { host: string; authorization: string; 'content-type': string }

let pt: PrivateTenant
let app: FastifyInstance
let db: TenantDb

beforeAll(async () => {
  pt = await privateTenant(adminPool, 'tpkreg')
  TENANT = pt.id
  HOST = `${pt.slug}.localhost`
  AUTH = pt.AUTH
  H = pt.H
  app = await buildApp(); await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 180_000)

beforeEach(async () => {
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {})
  await app.valkey.del(`passkeychal:${TENANT}:dev-user`).catch(() => {})
  // Also reset the failure counters: the malformed responses here would otherwise trip the
  // per-member 30-minute lock on a rerun.
  await app.valkey.del(`factor:try:${TENANT}:dev-user`, `factor:lock:${TENANT}:dev-user`).catch(() => {})
})

afterAll(async () => {
  await pt.dispose()
  await adminPool`DELETE FROM member_factors WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user'`.catch(() => {})
  await db.release(); await app.close(); await adminPool.end(); await pool.end()
}, 120_000)

describe('the Relying Party is the request host', () => {
  it('takes the host, without its port', () => {
    expect(rpIdFromHost('dev.localhost')).toBe('dev.localhost')
    expect(rpIdFromHost('dev.localhost:5173'), 'the port is not part of an RP ID').toBe('dev.localhost')
    expect(rpIdFromHost('wiki.acme.com')).toBe('wiki.acme.com')
    expect(rpIdFromHost(undefined), 'a request with no host is not an RP').toBe('')
  })

  it('the origin the browser will claim carries the port', () => {
    // The origin, unlike the RP ID, includes the port. The assertion is checked against the origin.
    expect(originFromHost('dev.localhost:5173')).toBe('http://dev.localhost:5173')
  })

  it('the options name this host as the RP', async () => {
    const res = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    expect(res.statusCode, res.body).toBe(201)
    const { options } = res.json() as { options: { rp: { id: string }; challenge: string } }
    expect(options.rp.id, 'the RP is the host this request came to').toBe(HOST)
  }, 120_000)
})

describe('the challenge is one-shot', () => {
  it('is banked when the options are issued, and gone once taken', async () => {
    const res = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    const { options } = res.json() as { options: { challenge: string } }

    const first = await takeChallenge(app.valkey, TENANT, 'dev-user')
    expect(first, 'the one the browser was given').toBe(options.challenge)
    // GETDEL is required because two requests carrying the same captured response must not both read it.
    expect(await takeChallenge(app.valkey, TENANT, 'dev-user'), 'a challenge is taken only once').toBeNull()
  }, 120_000)

  it('a confirmation with no live challenge is refused', async () => {
    const started = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    const { factorId } = started.json() as { factorId: string }
    await takeChallenge(app.valkey, TENANT, 'dev-user') // spend it out from under the request

    const res = await app.inject({
      method: 'POST', url: `/me/factors/${factorId}/passkey`, headers: H,
      payload: JSON.stringify({ response: { id: 'x', rawId: 'x', type: 'public-key', response: {}, clientExtensionResults: {} } }),
    })
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json<{ code: string }>().code).toBe('passkey_invalid')
  }, 120_000)

  it('a malformed response answers rather than throwing', async () => {
    // A 500 here would suggest a server fault when the browser response was simply invalid.
    const started = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    const { factorId } = started.json() as { factorId: string }
    const res = await app.inject({
      method: 'POST', url: `/me/factors/${factorId}/passkey`, headers: H,
      payload: JSON.stringify({ response: { nonsense: true } }),
    })
    expect(res.statusCode, res.body).toBe(400)
  }, 120_000)
})

describe('a pending passkey behaves like any other pending factor', () => {
  it('is listed as unfinished and counts for nothing', async () => {
    const res = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: JSON.stringify({ label: 'yubikey' }) })
    const { factorId } = res.json() as { factorId: string }

    const list = await listFactors(db, 'dev-user')
    const mine = list.find((f) => f.id === factorId)
    expect(mine?.kind, 'kind').toBe('passkey')
    expect(mine?.label).toBe('yubikey')
    expect(mine?.confirmedAt, 'not yet confirmed').toBeNull()
  }, 120_000)

  it('a new start clears the abandoned one', async () => {
    await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    const [row] = await adminPool<{ n: number }[]>`
      SELECT count(*)::int AS n FROM member_factors
      WHERE tenant_id = ${TENANT} AND member_sub = 'dev-user' AND confirmed_at IS NULL`
    expect(row!.n, 'abandoned starts do not pile up').toBe(1)
  }, 120_000)
})

describe('passkeys and TOTP share one list', () => {
  it('both kinds come back together', async () => {
    const totp = await startTotpEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', secret: generateTotpSecret(), label: 'phone' })
    await confirmFactor(db, totp.factorId, { skip: 'test fixture' })
    const pk = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user', label: 'yubikey' })
    await storePasskey(db, {
      tenantId: TENANT, factorId: pk.factorId,
      passkey: { credentialId: 'cred-pending', publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST },
    })
    await confirmFactor(db, pk.factorId, { skip: 'test fixture' })

    const list = await listFactors(db, 'dev-user')
    expect(list.map((f) => f.kind).sort(), 'one list, two kinds').toEqual(['passkey', 'totp'])
    expect(list.map((f) => f.label).sort()).toEqual(['phone', 'yubikey'])
  }, 120_000)

  it('the same credential id cannot be registered twice in a tenant', async () => {
    // The second row's sign counter would start behind the first's.
    const a = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
    const b = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
    const passkey = { credentialId: 'cred-duplicate', publicKey: 'pk', signCount: 0, transports: [], rpId: HOST }
    await storePasskey(db, { tenantId: TENANT, factorId: a.factorId, passkey })
    await expect(storePasskey(db, { tenantId: TENANT, factorId: b.factorId, passkey })).rejects.toThrow()
  }, 120_000)

  it('the options exclude what the member already holds', async () => {
    // Otherwise an authenticator the member already used silently creates a second credential.
    const pk = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
    await storePasskey(db, {
      tenantId: TENANT, factorId: pk.factorId,
      passkey: { credentialId: 'cred-held', publicKey: 'pk', signCount: 0, transports: ['usb'], rpId: HOST },
    })
    await confirmFactor(db, pk.factorId, { skip: 'test fixture' })

    const res = await app.inject({ method: 'POST', url: '/me/factors/passkey', headers: H, payload: '{}' })
    const { options } = res.json() as { options: { excludeCredentials?: { id: string }[] } }
    expect((options.excludeCredentials ?? []).map((c) => c.id), 'the one already held').toContain('cred-held')
  }, 120_000)
})

describe('what a domain move would strand', () => {
  it('counts members whose passkeys were made under another RP ID', async () => {
    const pk = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
    await storePasskey(db, {
      tenantId: TENANT, factorId: pk.factorId,
      passkey: { credentialId: 'cred-moved', publicKey: 'pk', signCount: 0, transports: [], rpId: HOST },
    })
    await confirmFactor(db, pk.factorId, { skip: 'test fixture' })

    expect(await passkeysStrandedBy(db, 'wiki.acme.com'), 'moving elsewhere strands them').toBe(1)
    expect(await passkeysStrandedBy(db, HOST), 'staying put strands nobody').toBe(0)
  }, 120_000)

  it('an unconfirmed passkey is not counted', async () => {
    const pk = await startPasskeyEnrolment(db, { tenantId: TENANT, memberSub: 'dev-user' })
    await storePasskey(db, {
      tenantId: TENANT, factorId: pk.factorId,
      passkey: { credentialId: 'cred-unconfirmed', publicKey: 'pk', signCount: 0, transports: [], rpId: HOST },
    })
    expect(await passkeysStrandedBy(db, 'wiki.acme.com'), 'it was never usable').toBe(0)
  }, 120_000)
})
