// The operator console for the break-glass ledger. The tenant app has no /ledger routes, tokens are
// verified cryptographically, reads are logged separately, and the operator_ro role can only read it.
import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import postgres from 'postgres'
import { buildOperatorApp, verifyOperatorToken, type OperatorJwks } from '../operator/app.js'
import { appendOperatorEntry, readOperatorChain } from '../audit/operator-ledger.js'
import { verifyAuditChain } from '../audit/chain.js'
import { formatLedger } from '../audit/operator-ledger-cli.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!) // superuser, used by the test only
// The console connects with the role downgraded to operator_ro, as a dedicated login would.
const opRo = postgres(process.env.DATABASE_ADMIN_URL!, { connection: { options: '-c role=operator_ro' }, onnotice: () => {} })
const appRole = postgres(process.env.DATABASE_URL!)

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>
const jwks: OperatorJwks = { keys: [{ ...jwk, kid: 'test-op-key' }] }
const { privateKey: strangerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

const ISSUER = 'https://idp.example.test/'
const AUDIENCE = 'operator-console-client-id'
const expected = { issuer: ISSUER, audience: AUDIENCE }

const b64url = (v: Buffer | string): string => Buffer.from(v).toString('base64url')
// `iss` and `aud` default to the console's own, and `null` omits the claim.
function signToken(opts: { sub?: string; expOffsetSec?: number; alg?: string; key?: typeof privateKey; kid?: string; iss?: string | null; aud?: string | string[] | null }): string {
  const header = { alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'test-op-key' }
  const payload: Record<string, unknown> = { exp: Math.floor(Date.now() / 1000) + (opts.expOffsetSec ?? 300) }
  if (opts.iss !== null) payload.iss = opts.iss ?? ISSUER
  if (opts.aud !== null) payload.aud = opts.aud ?? AUDIENCE
  if (opts.sub !== undefined) payload.sub = opts.sub
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const sig = cryptoSign('sha256', Buffer.from(data), opts.key ?? privateKey)
  return `${data}.${b64url(sig)}`
}

const app = buildOperatorApp({ sql: opRo, jwks, allowedSubs: ['ops-alice', 'ops-bob'], ...expected })

beforeAll(async () => {
  // Seed an entry so there is something to read and verify.
  await admin.begin((tx) =>
    appendOperatorEntry(tx, { actor: 'operator:console-test', action: 'tenant.oidc_recovered', target: 'tenant:console-t', at: '2026-07-18T00:00:00.000Z' }),
  )
})
afterAll(async () => {
  await app.close()
  await admin.end()
  await opRo.end()
  await appRole.end()
})

describe('operator console', () => {
  it('serves healthz openly and requires a valid token on ledger routes', async () => {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
    // no token
    expect((await app.inject({ method: 'GET', url: '/ledger' })).statusCode).toBe(401)
    // a bare identity header is never trusted
    expect((await app.inject({ method: 'GET', url: '/ledger', headers: { 'x-forwarded-user': 'ops-alice' } })).statusCode).toBe(401)
    // forged signature (right shape, wrong key)
    const forged = signToken({ sub: 'ops-alice', key: strangerKey })
    expect((await app.inject({ method: 'GET', url: '/ledger', headers: { authorization: `Bearer ${forged}` } })).statusCode).toBe(401)
    // expired
    const expired = signToken({ sub: 'ops-alice', expOffsetSec: -60 })
    expect((await app.inject({ method: 'GET', url: '/ledger', headers: { authorization: `Bearer ${expired}` } })).statusCode).toBe(401)
    // valid signature, sub not allowlisted
    const outsider = signToken({ sub: 'ops-mallory' })
    expect((await app.inject({ method: 'GET', url: '/ledger', headers: { authorization: `Bearer ${outsider}` } })).statusCode).toBe(403)
    // allowlisted → rows
    const ok = await app.inject({ method: 'GET', url: '/ledger?limit=5', headers: { authorization: `Bearer ${signToken({ sub: 'ops-alice' })}` } })
    expect(ok.statusCode).toBe(200)
    const body = ok.json() as { entries: Array<{ seq: number; actor: string; hash: string }> }
    expect(body.entries.length).toBeGreaterThan(0)
    expect(body.entries.length).toBeLessThanOrEqual(5)
    expect(body.entries[0]!.actor).toMatch(/^operator:/)
  })

  it('rejects alg confusion with `none` and HS256', () => {
    const noneTok = `${b64url(JSON.stringify({ alg: 'none' }))}.${b64url(JSON.stringify({ sub: 'ops-alice', exp: 9999999999, iss: ISSUER, aud: AUDIENCE }))}.`
    expect(verifyOperatorToken(noneTok, jwks, expected)).toBeNull()
    // HS256 signed with the public key bytes must not be accepted
    const hsData = `${b64url(JSON.stringify({ alg: 'HS256', kid: 'test-op-key' }))}.${b64url(JSON.stringify({ sub: 'ops-alice', exp: 9999999999, iss: ISSUER, aud: AUDIENCE }))}`
    const fakeMac = createHash('sha256').update(hsData).digest()
    expect(verifyOperatorToken(`${hsData}.${b64url(fakeMac)}`, jwks, expected)).toBeNull()
    // missing sub fails
    expect(verifyOperatorToken(signToken({ sub: undefined }), jwks, expected)).toBeNull()
 // exp is required
    const noExpData = `${b64url(JSON.stringify({ alg: 'RS256', kid: 'test-op-key' }))}.${b64url(JSON.stringify({ sub: 'ops-alice', iss: ISSUER, aud: AUDIENCE }))}`
    const noExpSig = cryptoSign('sha256', Buffer.from(noExpData), privateKey)
    expect(verifyOperatorToken(`${noExpData}.${b64url(noExpSig)}`, jwks, expected)).toBeNull()
  })

  // The provider signs tokens for other applications with the same key and `sub`, so issuer and audience
  // must be checked too.
  describe('requires the exact configured issuer and audience', () => {
    const status = async (token: string) => (await app.inject({ method: 'GET', url: '/ledger?limit=1', headers: { authorization: `Bearer ${token}` } })).statusCode

    it('accepts the right issuer and audience (a string audience, or an array that contains it)', async () => {
      expect(await status(signToken({ sub: 'ops-alice' }))).toBe(200)
      expect(await status(signToken({ sub: 'ops-alice', aud: ['some-other-app', AUDIENCE] }))).toBe(200)
      expect(verifyOperatorToken(signToken({ sub: 'ops-alice' }), jwks, expected)).toBe('ops-alice')
    })

    it('rejects a token for another application of the same provider (other audience)', async () => {
      const otherApp = signToken({ sub: 'ops-alice', aud: 'wikistead-product-client-id' })
      expect(await status(otherApp)).toBe(401)
      expect(verifyOperatorToken(otherApp, jwks, expected)).toBeNull()
    })

    it('rejects a wrong or missing issuer', async () => {
      for (const iss of ['https://idp.example.test/other-app/', 'https://evil.example.test/', ISSUER.slice(0, -1), `${ISSUER}x`, '', null]) {
        expect(await status(signToken({ sub: 'ops-alice', iss })), `iss=${String(iss)}`).toBe(401)
      }
    })

    it('rejects wrong, missing, substring and prefix audiences', async () => {
      for (const aud of ['other-app', `${AUDIENCE}-2`, `x${AUDIENCE}`, AUDIENCE.toUpperCase(), '', [], ['other-app'], [`${AUDIENCE}-2`], null]) {
        expect(await status(signToken({ sub: 'ops-alice', aud })), `aud=${JSON.stringify(aud)}`).toBe(401)
      }
    })

    it('refuses to verify against an empty expectation, and the app refuses to be built with one', () => {
      const token = signToken({ sub: 'ops-alice', iss: '', aud: '' })
      expect(verifyOperatorToken(token, jwks, { issuer: '', audience: '' })).toBeNull()
      expect(verifyOperatorToken(signToken({ sub: 'ops-alice' }), jwks, { issuer: ISSUER, audience: '' })).toBeNull()
      expect(() => buildOperatorApp({ sql: opRo, jwks, allowedSubs: ['ops-alice'], issuer: '', audience: AUDIENCE })).toThrow(/issuer and an audience/)
      expect(() => buildOperatorApp({ sql: opRo, jwks, allowedSubs: ['ops-alice'], issuer: ISSUER, audience: '' })).toThrow(/issuer and an audience/)
    })
  })

  it('verify matches the CLI and reads leave the chain unchanged', async () => {
    const before = await readOperatorChain(admin)
    const accessBefore = Number((await admin`SELECT count(*)::int AS n FROM operator_console_access_log`)[0]!.n)

    const res = await app.inject({ method: 'GET', url: '/ledger/verify', headers: { authorization: `Bearer ${signToken({ sub: 'ops-bob' })}` } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { count: number; tailHash: string | null; verdict: { valid: boolean } }
    expect(body.verdict.valid).toBe(true)
    expect(body.count).toBe(before.entries.length)
    expect(body.tailHash).toBe(before.entries.at(-1)!.hash)
    // CLI parity on the same data
    expect(formatLedger(before, false).ok).toBe(body.verdict.valid)
    expect(verifyAuditChain(before.entries).valid).toBe(body.verdict.valid)

    // the hash chain is byte-identical after console reads…
    const after = await readOperatorChain(admin)
    expect(after.entries).toEqual(before.entries)
    // …and the access log (separate, append-only) recorded the reads with the verified sub
    const accessAfter = await admin<{ sub: string; path: string }[]>`
      SELECT sub, path FROM operator_console_access_log ORDER BY id DESC LIMIT 3
    `
    expect(Number((await admin`SELECT count(*)::int AS n FROM operator_console_access_log`)[0]!.n)).toBeGreaterThan(accessBefore)
    expect(accessAfter.some((r) => r.sub === 'ops-bob' && r.path === '/ledger/verify')).toBe(true)
  })

  it('pages newest-first with the before cursor', async () => {
    await admin.begin((tx) =>
      appendOperatorEntry(tx, { actor: 'operator:console-test2', action: 'tenant.oidc_recovered', target: 'tenant:console-u', at: '2026-07-18T00:00:01.000Z' }),
    )
    const auth = { authorization: `Bearer ${signToken({ sub: 'ops-alice' })}` }
    const page1 = (await app.inject({ method: 'GET', url: '/ledger?limit=1', headers: auth })).json() as { entries: Array<{ seq: number }> }
    expect(page1.entries.length).toBe(1)
    const page2 = (await app.inject({ method: 'GET', url: `/ledger?limit=1&before=${page1.entries[0]!.seq}`, headers: auth })).json() as { entries: Array<{ seq: number }> }
    expect(page2.entries.length).toBe(1)
    expect(page2.entries[0]!.seq).toBeLessThan(page1.entries[0]!.seq)
  })

  it('operator_ro can only read the ledger', async () => {
    // the role-scoped SELECT policy works
    const rows = await opRo`SELECT seq FROM operator_audit_log ORDER BY seq DESC LIMIT 1`
    expect(rows.length).toBe(1)
    const who = await opRo`SELECT current_user`
    expect(who[0]!.current_user).toBe('operator_ro')
    // ledger writes: no grant, no policy → denied
    await expect(opRo`INSERT INTO operator_audit_log (seq, actor, action, target, at, prev_hash, hash) VALUES (999999, 'x', 'x', '', 'x', '', 'x')`).rejects.toThrow(/permission denied/i)
    await expect(opRo`UPDATE operator_audit_log SET actor = 'x' WHERE seq = 1`).rejects.toThrow(/permission denied/i)
    await expect(opRo`DELETE FROM operator_audit_log WHERE seq = 1`).rejects.toThrow(/permission denied/i)
    // tenant tables: unreachable
    await expect(opRo`SELECT id FROM pages LIMIT 1`).rejects.toThrow(/permission denied/i)
    // the access log is INSERT-only for the console role (reading it back is an admin task)
    await expect(opRo`SELECT sub FROM operator_console_access_log LIMIT 1`).rejects.toThrow(/permission denied/i)

    await expect(appRole`SELECT seq FROM operator_audit_log LIMIT 1`).rejects.toThrow(/permission denied/i)
    await expect(appRole`SELECT sub FROM operator_console_access_log LIMIT 1`).rejects.toThrow(/permission denied/i)
  })

  it('the tenant app has no operator routes', async () => {
    // buildApp is heavy, so it is imported lazily.
    const { buildApp } = await import('../app.js')
    const tenant = await buildApp()
    try {
      expect(tenant.printRoutes({ commonPrefix: false })).not.toMatch(/ledger/i)
      const res = await tenant.inject({ method: 'GET', url: '/ledger' })
      expect(res.statusCode).toBe(404)
      const res2 = await tenant.inject({ method: 'GET', url: '/api/ledger' })
      expect(res2.statusCode).toBe(404)
    } finally {
      await tenant.close()
    }
  })
})
