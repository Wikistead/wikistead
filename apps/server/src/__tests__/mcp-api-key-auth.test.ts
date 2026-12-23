// /mcp accepts `wks_` API keys through the same gates as every other API-key route: narrowing, scope
// ceiling, key health, entitlement, rate limit and membership.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID, randomBytes } from 'node:crypto'
import postgres from 'postgres'
import IORedis from 'ioredis'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { createApiKey } from '../routes/api-keys.js'
import { subjectPrefixFor } from '../routes/admin-connections.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { registerNarrowedKeyGate, resetNarrowedKeyGate } from '@wikistead/hooks'
import { registerEntitlementsResolver, resetEntitlementsResolver, UNLIMITED, type Entitlements } from '@wikistead/entitlements'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const T = 'tenant_dev'
const HOST = 'dev.localhost'
const OWNER = 'dev-user' // shared, already a member of tenant_dev (per the API key scope tests et al.)
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'pro', isolation: 'logical' }) as Tenant

let db: TenantDb
let app: FastifyInstance

beforeAll(async () => { db = await acquireTenantDb(asTenant(T)); app = await buildApp(); await app.ready() }, 60_000)
afterAll(async () => {
  resetNarrowedKeyGate()
  resetEntitlementsResolver()
  await admin`DELETE FROM api_keys WHERE tenant_id = ${T} AND name LIKE ${`mcp-apikey-%`}`.catch(() => {})
  await app.close()
  await db.release(); await valkey.quit(); await admin.end(); await pool.end()
}, 60_000)
beforeEach(() => { resetNarrowedKeyGate(); resetEntitlementsResolver() })

const rpc = (token: string, body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) =>
  app.inject({
    method: 'POST', url: '/mcp',
    headers: { host: HOST, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: body as object,
  })

const mint = (name: string, over: { scope?: 'read' | 'write'; capabilities?: readonly string[] | null; spaces?: readonly string[] | null } = {}) =>
  createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: OWNER, name: `mcp-apikey-${name}-${STAMP}`, ...over })

describe('accepts an ordinary API key on /mcp', () => {
  it('a valid, un-narrowed, write-scope key authenticates and reaches the JSON-RPC surface', async () => {
    const k = await mint('positive')
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().result.tools.map((t: { name: string }) => t.name)).toContain('get_page')
  })

  it('initialize also authenticates (not just tools/list)', async () => {
    const k = await mint('init')
    const res = await rpc(k.plaintext, { jsonrpc: '2.0', id: 1, method: 'initialize' })
    expect(res.statusCode).toBe(200)
    expect(res.json().result.serverInfo.name).toBe('wikistead')
  })
})

describe('/mcp refuses every narrowed key', () => {
  // A stub gate table: permissive elsewhere, refusing the unlisted `/mcp` pattern.
  const denyMcpOnly = (r: { routePattern: string | undefined }) => r.routePattern !== '/mcp'

  it('a capability-narrowed key is refused when the registered gate has no /mcp rule', async () => {
    registerNarrowedKeyGate(denyMcpOnly)
    const k = await mint('narrowed-cap', { capabilities: ['view', 'edit', 'publish', 'delete'] })
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(401)
  })

  it('a space-confined key is refused too', async () => {
    registerNarrowedKeyGate(denyMcpOnly)
    const k = await mint('narrowed-space', { spaces: [] })
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(401)
  })

  it('with no gate registered, a narrowed key is refused', async () => {
    resetNarrowedKeyGate() // no gate registered: getNarrowedKeyGate() returns null
    const k = await mint('narrowed-nogate', { capabilities: ['view'] })
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(401)
  })

  it('an un-narrowed key is unaffected', async () => {
    registerNarrowedKeyGate(() => true)
    const k = await mint('unnarrowed-control')
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(200)
  })
})

describe('/mcp scope ceiling', () => {
  it('a read-scope key cannot call a write tool (JSON-RPC isError, not an HTTP 403)', async () => {
    const k = await mint('scope-read', { scope: 'read' })
    const res = await rpc(k.plaintext, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_page', arguments: { spaceId: 's1' } } })
    expect(res.statusCode, res.body).toBe(200) // the HTTP call succeeds: auth passed
    const result = res.json().result
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain("'write'")
  })

  it('a read-scope key can still call a read tool', async () => {
    const k = await mint('scope-read-ok', { scope: 'read' })
    const res = await rpc(k.plaintext, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    expect(res.statusCode, res.body).toBe(200) // the read ceiling does not refuse /mcp itself
  })

  it('a write-scope key passes the scope gate of a write tool', async () => {
    const k = await mint('scope-write')
    const res = await rpc(k.plaintext, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_page', arguments: { spaceId: 'nonexistent-space' } } })
    expect(res.statusCode, res.body).toBe(200)
    // It may still fail on FGA or space existence, but not on scope.
    const result = res.json().result
    if (result.isError) expect(result.content[0].text).not.toContain("'write'")
  })
})

describe('/mcp refuses deactivated, expired and revoked keys with a uniform 401', () => {
  const OWNER2 = `mcp-apikey-owner-${STAMP}`
  beforeAll(async () => {
    await admin`INSERT INTO members (tenant_id, sub, role) VALUES (${T}, ${OWNER2}, 'member')
                ON CONFLICT (tenant_id, sub) DO UPDATE SET deactivated_at = NULL`
  })
  afterAll(async () => { await admin`DELETE FROM members WHERE tenant_id = ${T} AND sub = ${OWNER2}`.catch(() => {}) })

  it('an owner-deactivated key is refused with 401', async () => {
    const k = await createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: OWNER2, name: `mcp-apikey-deact-${STAMP}` })
    await admin`UPDATE members SET deactivated_at = now(), deactivation_reason = 'downgrade_freeze' WHERE tenant_id = ${T} AND sub = ${OWNER2}`
    try {
      expect((await rpc(k.plaintext)).statusCode).toBe(401)
    } finally {
      await admin`UPDATE members SET deactivated_at = NULL, deactivation_reason = NULL WHERE tenant_id = ${T} AND sub = ${OWNER2}`
    }
  })

  it('an expired key is refused', async () => {
    const k = await createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: OWNER, name: `mcp-apikey-exp-${STAMP}` })
    await admin`UPDATE api_keys SET expires_at = now() - interval '1 hour' WHERE id = ${k.id}`
    try {
      expect((await rpc(k.plaintext)).statusCode).toBe(401)
    } finally {
      await admin`DELETE FROM api_keys WHERE id = ${k.id}`.catch(() => {})
    }
  })

  it('a revoked key is refused', async () => {
    const k = await createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: OWNER, name: `mcp-apikey-rev-${STAMP}` })
    await admin`UPDATE api_keys SET revoked_at = now() WHERE id = ${k.id}`
    expect((await rpc(k.plaintext)).statusCode).toBe(401)
  })

  it('an unknown token (never issued) is refused, same as any other malformed key', async () => {
    const bogus = `wks_${randomBytes(6).toString('base64url')}_${randomBytes(24).toString('base64url')}`
    expect((await rpc(bogus)).statusCode).toBe(401)
  })
})

describe('/mcp apiAccess entitlement gate', () => {
  it('a plan without apiAccess is refused even for an otherwise-healthy, un-narrowed key', async () => {
    // A plan downgrade must stop an already issued key, so the resolver is swapped after issuing.
    const k = await mint('apiaccess')
    registerEntitlementsResolver(() => ({ ...UNLIMITED, apiAccess: false }))
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(401)
  })
})

describe('/mcp rate limiting', () => {
  it('trips per key at the entitlement cap with 401 and Retry-After', async () => {
    const limits = (perKey: number, perTenant: number): Entitlements => ({ ...UNLIMITED, apiRateLimit: { perKey, perTenant } })
    const k = await mint('ratelimit')
    await valkey.del(`apikey-rl:key:${k.id}`)
    await valkey.del(`apikey-rl:tenant:${T}`)
    registerEntitlementsResolver(() => limits(2, 1000))
    expect((await rpc(k.plaintext)).statusCode).toBe(200) // 1
    expect((await rpc(k.plaintext)).statusCode).toBe(200) // 2
    const third = await rpc(k.plaintext)
    expect(third.statusCode, third.body).toBe(401) // this route answers 401 where 429 might be expected
    expect(third.headers['retry-after']).toBeTruthy()
  })

  it('self-host unlimited (default resolver) never rate-limits /mcp', async () => {
    const k = await mint('ratelimit-unlimited')
    await valkey.del(`apikey-rl:key:${k.id}`)
    await valkey.del(`apikey-rl:tenant:${T}`)
    for (let i = 0; i < 6; i++) expect((await rpc(k.plaintext)).statusCode).toBe(200)
  })
})

describe('/mcp isTenantMember backstop', () => {
  it('refuses a key whose owner has no FGA membership, though verifyApiKey passes it', async () => {
    // This owner was never a member (no `members` row, no FGA tuple), which `verifyApiKey` alone cannot see.
    const ghost = `mcp-apikey-ghost-${STAMP}`
    const k = await createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: ghost, name: `mcp-apikey-ghost-key-${STAMP}` })
    const res = await rpc(k.plaintext)
    expect(res.statusCode, res.body).toBe(401)
  })

  it('granting FGA membership makes the same key work', async () => {
    const grantee = `mcp-apikey-grantee-${STAMP}`
    const k = await createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: grantee, name: `mcp-apikey-grantee-key-${STAMP}` })
    expect((await rpc(k.plaintext)).statusCode, 'refused before membership').toBe(401)
    await ensureMembers(T, [grantee])
    try {
      expect((await rpc(k.plaintext)).statusCode, 'the same key works once the owner is a member').toBe(200)
    } finally {
      await deleteTuples(fgaClient, memberTuples(T, [grantee])).catch(() => {})
    }
  })
})

describe('/mcp per-connection mcp_enabled gate on the API-key path', () => {
  const connId = randomUUID()
  const prefix = subjectPrefixFor(connId)
  const namespacedSub = `${prefix}mcpkey${STAMP}`

  beforeAll(async () => {
    await admin`INSERT INTO tenant_oidc (id, tenant_id, issuer, client_id, scopes, redirect_uri, enabled, sort, subject_prefix)
      VALUES (${connId}, ${T}, ${'https://issuer.invalid/'}, ${'mcp-apikey-client'}, 'openid email profile', ${'https://dev.localhost/auth/callback'}, true, 99, ${prefix})`
    await writeTuples(fgaClient, memberTuples(T, [namespacedSub])).catch(() => {})
  })
  afterAll(async () => {
    await deleteTuples(fgaClient, memberTuples(T, [namespacedSub])).catch(() => {})
    await admin`DELETE FROM tenant_oidc WHERE id = ${connId}`.catch(() => {})
  })

  it('refuses a switched-off connection\'s member via API key too', async () => {
    const k = await createApiKey(db, { tenantId: T, plan: 'pro', ownerUserId: namespacedSub, name: `mcp-apikey-connkey-${STAMP}` })
    expect((await rpc(k.plaintext)).statusCode, 'on by default').toBe(200)
    await admin`UPDATE tenant_oidc SET mcp_enabled = false WHERE id = ${connId}`
    try {
      expect((await rpc(k.plaintext)).statusCode, 'the switch is enforced for an API key exactly as for an OAuth token').toBe(401)
    } finally {
      await admin`UPDATE tenant_oidc SET mcp_enabled = true WHERE id = ${connId}`
    }
    expect((await rpc(k.plaintext)).statusCode, 'and switching it back restores access').toBe(200)
  })
})
