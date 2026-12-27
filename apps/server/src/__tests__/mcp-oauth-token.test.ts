// The single-use claim needs a real transaction, hence a real TenantDb.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import formbody from '@fastify/formbody'
import IORedis from 'ioredis'
import postgres from 'postgres'
import { createHash } from 'node:crypto'
import type { Tenant } from '@wikistead/types'
import { verifyMcpAccessToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { saveAuthCode, type AuthCode } from '../auth/mcp-oauth-store.js'
import { verifyPkceS256, ttlFromEnv, mcpOAuthTokenPlugin } from '../routes/mcp-oauth-token.js'

const SECRET = process.env.GUEST_TOKEN_SECRET!
const valkey = new IORedis(TEST_VALKEY_URL)
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
const VERIFIER = 'the-code-verifier-0123456789-abcdefghijklmnop'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const hashHex = (s: string) => createHash('sha256').update(s).digest('hex') // mirrors auth/mcp-oauth-refresh.ts's hashToken

const OTHER_TENANT_ID = 'tenant_other_mcp_token'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant

let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
let otherDb: TenantDb
// Swapped by useTenant() for cross-tenant tests. Tests in this file run sequentially.
let activeTenantId: string
let activeDb: TenantDb
function useTenant(id: string, tdb: TenantDb) { activeTenantId = id; activeDb = tdb }

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  await adminPool`INSERT INTO tenants (id, slug, plan) VALUES (${OTHER_TENANT_ID}, ${OTHER_TENANT_ID}, 'free')
                  ON CONFLICT (id) DO NOTHING`
  otherDb = await acquireTenantDb(asTenant(OTHER_TENANT_ID))
  useTenant(tenant.id, db)

  app = Fastify()
  await app.register(formbody)
  ;(app as unknown as { valkey: IORedis }).valkey = valkey
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { tenant: unknown }).tenant = { id: activeTenantId }
    ;(req as unknown as { db: unknown }).db = activeDb
  })
  await app.register(mcpOAuthTokenPlugin)
  await app.ready()
}, 30_000)

afterAll(async () => {
  await app.close()
  await valkey.quit()
  // Release the reserved connection before pool.end(), or the hook times out.
  await db.release()
  await otherDb.release()
  await adminPool`DELETE FROM tenants WHERE id = ${OTHER_TENANT_ID}`.catch(() => {})
  await adminPool.end()
  await pool.end()
})

async function issueCode(code: string, over: Partial<AuthCode> = {}) {
  await saveAuthCode(valkey, code, {
    sub: 'user-1', tenantId: tenant.id, clientId: 'mcp_x', redirectUri: 'https://claude.ai/cb',
    codeChallenge: CHALLENGE, scopes: ['read', 'write'], groups: [], ...over,
  })
}
const post = (body: Record<string, string>) => app.inject({ method: 'POST', url: '/mcp/oauth/token', payload: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
const goodBody = (code: string) => ({ grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: 'mcp_x', redirect_uri: 'https://claude.ai/cb' })
// Binds the code to the active tenant, so that the exchange works after switching tenants.
const exchange = async (over: Partial<AuthCode> = {}) => {
  const c = `tk_ex_${Math.random().toString(36).slice(2)}`
  await issueCode(c, { tenantId: activeTenantId, ...over })
  const res = await post(goodBody(c))
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as { access_token: string; refresh_token: string }
}

describe('verifyPkceS256', () => {
  it('accepts the matching verifier, rejects a wrong/empty one', () => {
    expect(verifyPkceS256(VERIFIER, CHALLENGE)).toBe(true)
    expect(verifyPkceS256('wrong', CHALLENGE)).toBe(false)
    expect(verifyPkceS256('', CHALLENGE)).toBe(false)
    expect(verifyPkceS256(VERIFIER, '')).toBe(false)
  })
})

// Out-of-range values fall back to the default. They are not clamped.
describe('ttlFromEnv', () => {
  it('passes an in-range value through unchanged', () => {
    expect(ttlFromEnv('X', '7200', 3600, 60, 86_400)).toBe(7200)
  })
  it('falls back to the default on too-low, too-high, and non-numeric values', () => {
    expect(ttlFromEnv('X', '1', 3600, 60, 86_400)).toBe(3600)
    expect(ttlFromEnv('X', '999999999', 3600, 60, 86_400)).toBe(3600)
    expect(ttlFromEnv('X', 'not-a-number', 3600, 60, 86_400)).toBe(3600)
    expect(ttlFromEnv('X', undefined, 3600, 60, 86_400)).toBe(3600)
  })
  it('treats a blank value as unset, without a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(ttlFromEnv('X', '', 3600, 60, 86_400)).toBe(3600)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('POST /mcp/oauth/token: code → tenant-bound access token', () => {
  it('exchanges a valid code for a tenant-bound access token (verifiable, correct sub/scopes)', async () => {
    const c = `tk_ok_${Date.now()}`
    await issueCode(c)
    const res = await post(goodBody(c))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.token_type).toBe('Bearer')
    expect(body.scope).toBe('read write')
    const claims = await verifyMcpAccessToken({ secret: SECRET }, body.access_token)
    expect(claims).toMatchObject({ sub: 'user-1', tenantId: tenant.id, scopes: ['read', 'write'] })
  })

  it('rejects a wrong PKCE verifier (invalid_grant): the code was already consumed (single-use)', async () => {
    const c = `tk_pkce_${Date.now()}`
    await issueCode(c)
    const res = await post({ ...goodBody(c), code_verifier: 'not-the-verifier' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('invalid_grant')
    // and the code is now consumed (GETDEL) → a retry with the right verifier also fails.
    expect((await post(goodBody(c))).statusCode).toBe(400)
  })

  it('rejects a mismatched client_id / redirect_uri, and a cross-tenant code', async () => {
    const c1 = `tk_cid_${Date.now()}`; await issueCode(c1)
    expect((await post({ ...goodBody(c1), client_id: 'mcp_other' })).json().error).toBe('invalid_grant')
    const c2 = `tk_ru_${Date.now()}`; await issueCode(c2)
    expect((await post({ ...goodBody(c2), redirect_uri: 'https://claude.ai/other' })).json().error).toBe('invalid_grant')
    const c3 = `tk_tn_${Date.now()}`; await issueCode(c3, { tenantId: 'tenant_other' }) // another tenant
    expect((await post(goodBody(c3))).json().error).toBe('invalid_grant') // req.tenant is `tenant.id`
  })

  it('rejects an unknown/consumed code and a wrong grant_type', async () => {
    expect((await post(goodBody('no-such-code'))).json().error).toBe('invalid_grant')
    expect((await post({ ...goodBody('x'), grant_type: 'password' })).json().error).toBe('unsupported_grant_type')
  })
})

// refresh_token grant: rotation, family-wide reuse detection, tenant and client_id binding.
describe('POST /mcp/oauth/token: grant_type=refresh_token', () => {
  it('returns a refresh_token for authorization_code, and redeeming it rotates both tokens', async () => {
    const first = await exchange()
    expect(first.refresh_token).toMatch(/^mcpr_/)
    const res = await post({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: 'mcp_x' })
    expect(res.statusCode, res.body).toBe(200)
    const second = res.json() as { access_token: string; refresh_token: string; scope: string }
    // An access token is a deterministic signature over its claims, so two mints in the same second can be
    // identical. Only the refresh token must differ.
    expect(second.refresh_token).not.toBe(first.refresh_token)
    expect(second.scope).toBe('read write')
    const claims = await verifyMcpAccessToken({ secret: SECRET }, second.access_token)
    expect(claims).toMatchObject({ sub: 'user-1', tenantId: tenant.id, scopes: ['read', 'write'] })
  })

  it('the same refresh token cannot be redeemed twice (single-use)', async () => {
    const { refresh_token } = await exchange()
    const first = await post({ grant_type: 'refresh_token', refresh_token, client_id: 'mcp_x' })
    expect(first.statusCode).toBe(200)
    const replay = await post({ grant_type: 'refresh_token', refresh_token, client_id: 'mcp_x' })
    expect(replay.statusCode).toBe(400)
    expect(replay.json().error).toBe('invalid_grant')
  })

  it('reuse burns the whole family, including newer tokens', async () => {
    const a = await exchange()
    const rB = await post({ grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: 'mcp_x' })
    const b = rB.json() as { refresh_token: string }
    const rC = await post({ grant_type: 'refresh_token', refresh_token: b.refresh_token, client_id: 'mcp_x' })
    const c = rC.json() as { refresh_token: string }
    // Replay the first token (already long rotated away).
    const replayA = await post({ grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: 'mcp_x' })
    expect(replayA.json().error).toBe('invalid_grant')
    // The live token C must be refused too.
    const useC = await post({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: 'mcp_x' })
    expect(useC.statusCode, 'replay must burn the live sibling too').toBe(400)
    expect(useC.json().error).toBe('invalid_grant')
  })

  it('a token is invisible across tenants, in both directions', async () => {
    const mine = await exchange()
    useTenant(OTHER_TENANT_ID, otherDb)
    const crossed = await post({ grant_type: 'refresh_token', refresh_token: mine.refresh_token, client_id: 'mcp_x' })
    useTenant(tenant.id, db)
    expect(crossed.json().error).toBe('invalid_grant')
    // and the token minted under `tenant.id` is unaffected: a lookup that found nothing must not have
    // touched the real row.
    const stillMine = await post({ grant_type: 'refresh_token', refresh_token: mine.refresh_token, client_id: 'mcp_x' })
    expect(stillMine.statusCode, 'a cross-tenant miss must not have consumed the real row').toBe(200)

    // And the reverse: mint under the other tenant, try to redeem under `tenant.id`.
    useTenant(OTHER_TENANT_ID, otherDb)
    const theirs = await exchange()
    useTenant(tenant.id, db)
    const crossedBack = await post({ grant_type: 'refresh_token', refresh_token: theirs.refresh_token, client_id: 'mcp_x' })
    expect(crossedBack.json().error).toBe('invalid_grant')
  })

  it('burns the family on a wrong client_id and consumes nothing on a missing one', async () => {
    const { refresh_token } = await exchange()
    const wrong = await post({ grant_type: 'refresh_token', refresh_token, client_id: 'mcp_impostor' })
    expect(wrong.json().error).toBe('invalid_grant')
    const retryRight = await post({ grant_type: 'refresh_token', refresh_token, client_id: 'mcp_x' })
    expect(retryRight.statusCode, 'the mismatch must burn the family, not just consume the token').toBe(400)
    expect(retryRight.json().error).toBe('invalid_grant')

    // Omitting client_id does not consume the token.
    const b = await exchange()
    const missing = await post({ grant_type: 'refresh_token', refresh_token: b.refresh_token })
    expect(missing.json().error).toBe('invalid_request')
    const stillGood = await post({ grant_type: 'refresh_token', refresh_token: b.refresh_token, client_id: 'mcp_x' })
    expect(stillGood.statusCode, 'a malformed (client_id-less) request must not have consumed the token').toBe(200)
  })

  it('an expired unused token is refused without burning the family', async () => {
    const familyId = `fam_exp_${Date.now()}`
    const liveToken = `mcpr_live_${Date.now()}`
    const expiredToken = `mcpr_expired_${Date.now()}`
    await db.sql`
      INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at)
      VALUES (${tenant.id}, ${hashHex(liveToken)}, ${familyId}, 'mcp_x', 'user-1', ${db.sql.array(['read'])}, ${db.sql.array([])}, now() + interval '1 hour')`
    await db.sql`
      INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at)
      VALUES (${tenant.id}, ${hashHex(expiredToken)}, ${familyId}, 'mcp_x', 'user-1', ${db.sql.array(['read'])}, ${db.sql.array([])}, now() - interval '1 hour')`
    const expired = await post({ grant_type: 'refresh_token', refresh_token: expiredToken, client_id: 'mcp_x' })
    expect(expired.json().error).toBe('invalid_grant')
    const live = await post({ grant_type: 'refresh_token', refresh_token: liveToken, client_id: 'mcp_x' })
    expect(live.statusCode, 'expiry-without-use must not burn a live sibling in the same family').toBe(200)
  })

  // Reuse detection has no age cutoff, so a future prune must not add one.
  it('replaying a long-rotated token burns the family, even 400 days past expiry', async () => {
    const familyId = `fam_old_${Date.now()}`
    const oldUsedToken = `mcpr_oldused_${Date.now()}`
    const siblingToken = `mcpr_sibling_${Date.now()}`
    await db.sql`
      INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at, used_at)
      VALUES (${tenant.id}, ${hashHex(oldUsedToken)}, ${familyId}, 'mcp_x', 'user-1', ${db.sql.array(['read'])}, ${db.sql.array([])},
              now() - interval '400 days', now() - interval '400 days')`
    await db.sql`
      INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, groups, expires_at)
      VALUES (${tenant.id}, ${hashHex(siblingToken)}, ${familyId}, 'mcp_x', 'user-1', ${db.sql.array(['read'])}, ${db.sql.array([])}, now() + interval '1 hour')`
    const replay = await post({ grant_type: 'refresh_token', refresh_token: oldUsedToken, client_id: 'mcp_x' })
    expect(replay.json().error).toBe('invalid_grant')
    const sibling = await post({ grant_type: 'refresh_token', refresh_token: siblingToken, client_id: 'mcp_x' })
    expect(sibling.statusCode, 'a 400-day-old replay must still burn its (still-live) family').toBe(400)
    expect(sibling.json().error).toBe('invalid_grant')
  })

  it('authorizationServerMetadata advertises refresh_token', async () => {
    const { authorizationServerMetadata } = await import('../routes/mcp-oauth-metadata.js')
    expect(authorizationServerMetadata({ protocol: 'https', headers: { host: 'x.test' } }).grant_types_supported)
      .toEqual(['authorization_code', 'refresh_token'])
  })
})
