// Under a shared IdP a member of tenant A must not be accepted on tenant B's host. The first test uses a
// real RS256 token from a real JWKS endpoint.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { generateKeyPair, exportJWK, SignJWT, type KeyLike } from 'jose'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { registerAuthProvider, resetAuthProviders } from '@wikistead/hooks'
import { groupFgaId } from '../auth/group-sync.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)

// A tenant the token's owner does not belong to. The owner is a member of tenant_dev, as with a shared IdP.
const OTHER_SLUG = 'tmember'
const OTHER_ID = 'tenant_tmember'
const INSIDER = 'tmember-insider' // a member of tenant_dev
const GROUP_MEMBER = 'tmember-grp' // a member of tenant_dev only through a group
const GROUP_NAME = 'tmember-team'

let app: FastifyInstance
let devTenant: Tenant
let devDb: TenantDb
let jwks: { url: string; mint: (sub: string, claims?: Record<string, unknown>) => Promise<string>; close: () => Promise<void> }

/** A real JWKS endpoint and a signer for it. */
async function startJwksIssuer(issuerUrl: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  Object.assign(jwk, { kid: 'tmember', alg: 'RS256', use: 'sig' })
  const server: Server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ keys: [jwk] }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}/jwks`,
    async mint(sub: string, claims: Record<string, unknown> = {}) {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'tmember' })
        .setIssuer(issuerUrl)
        .setSubject(sub)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey as KeyLike)
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

beforeAll(async () => {
  const issuer = 'https://idp.tmember.test/'
  jwks = await startJwksIssuer(issuer)
  process.env.OIDC_ISSUER = issuer
  process.env.OIDC_JWKS_URI = jwks.url
  app = await buildApp()
  await app.ready()

  devTenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  devDb = await acquireTenantDb(devTenant)
  await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${OTHER_ID}, ${OTHER_SLUG}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
  // start from an empty tenant so leftovers from earlier runs do not affect the result
  await admin`DELETE FROM spaces WHERE tenant_id = ${OTHER_ID}`
  // one at a time: OpenFGA rejects a whole batch if any tuple in it already exists
  for (const tuple of [
    { user: `user:${INSIDER}`, relation: 'member', object: `tenant:${devTenant.id}` },
    // the group-derived member has no direct user tuple: membership reaches them only through the group
    { user: `user:${GROUP_MEMBER}`, relation: 'member', object: `group:${groupFgaId(devTenant.id, GROUP_NAME)}` },
    { user: `group:${groupFgaId(devTenant.id, GROUP_NAME)}#member`, relation: 'member', object: `tenant:${devTenant.id}` },
    // provision the other tenant like a real one, including the space-creation grant
    { user: `tenant:${OTHER_ID}#member`, relation: 'space_creator', object: `tenant:${OTHER_ID}` },
  ]) await writeTuples(fgaClient, [tuple]).catch(() => {})
}, 40_000)

afterAll(async () => {
  resetAuthProviders()
  await deleteTuples(fgaClient, [
    { user: `user:${INSIDER}`, relation: 'member', object: `tenant:${devTenant.id}` },
    { user: `user:${GROUP_MEMBER}`, relation: 'member', object: `group:${groupFgaId(devTenant.id, GROUP_NAME)}` },
    { user: `group:${groupFgaId(devTenant.id, GROUP_NAME)}#member`, relation: 'member', object: `tenant:${devTenant.id}` },
    { user: `tenant:${OTHER_ID}#member`, relation: 'space_creator', object: `tenant:${OTHER_ID}` },
  ]).catch(() => {})
  await admin`DELETE FROM api_keys WHERE tenant_id = ${OTHER_ID}`
  await admin`DELETE FROM spaces WHERE tenant_id = ${OTHER_ID}`
  await admin`DELETE FROM tenants WHERE id = ${OTHER_ID}`
  await devDb?.release()
  await app.close()
  await jwks.close()
  await valkey.quit()
  await admin.end()
  await pool.end()
})

const get = (url: string, host: string, token: string) =>
  app.inject({ method: 'GET', url, headers: { host, authorization: `Bearer ${token}` } })

describe('the tenant binding', () => {
  it('refuses a bearer token from another tenant with a plain 401', async () => {
    const token = await jwks.mint(INSIDER)

    const ownTenant = await get('/me/capabilities', 'dev.localhost', token)
    expect(ownTenant.statusCode, 'own tenant should work').toBe(200)

    const crossTenant = await get('/me/capabilities', `${OTHER_SLUG}.localhost`, token)
    expect(crossTenant.statusCode, 'other tenant should refuse').toBe(401)

    // identical to a plain bad token, so it does not reveal which tenants the subject belongs to
    const garbage = await get('/me/capabilities', `${OTHER_SLUG}.localhost`, 'not-a-token')
    expect(crossTenant.body).toBe(garbage.body)
  })

  it('refuses creating a space in another tenant', async () => {
    const token = await jwks.mint(INSIDER)
    const res = await app.inject({
      method: 'POST', url: '/spaces',
      headers: { host: `${OTHER_SLUG}.localhost`, authorization: `Bearer ${token}` },
      payload: { name: 'intruder' },
    })
    // without the check this would return 201 and make the outsider manager
    expect(res.statusCode, 'outsider should be refused').toBe(401)
    const spaces = await admin`SELECT id FROM spaces WHERE tenant_id = ${OTHER_ID}`
    expect(spaces.length, 'no space should be created').toBe(0)
  })

  it('refuses a token whose own tenant claim disagrees with the host it is presented to', async () => {
    const token = await jwks.mint(INSIDER, { tenant: OTHER_ID })
    const res = await get('/me/capabilities', 'dev.localhost', token)
    expect(res.statusCode).toBe(401)
    // a token with no tenant claim is unaffected: the verifier returns "" for an absent claim
    expect((await get('/me/capabilities', 'dev.localhost', await jwks.mint(INSIDER))).statusCode).toBe(200)
  })

  it('admits a member who only holds membership through a group', async () => {
    const res = await get('/me/capabilities', 'dev.localhost', await jwks.mint(GROUP_MEMBER))
    expect(res.statusCode, 'group member should be admitted').toBe(200)
  })

  it('refuses a member as soon as their membership ends', async () => {
    const sub = 'tmember-removed'
    await writeTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${devTenant.id}` }])
    const sid = await createSession(valkey, { tenantId: devTenant.id, sub, role: 'member' })
    const cookie = `${SESSION_COOKIE}=${sid}`
    const before = await app.inject({ method: 'GET', url: '/me/capabilities', headers: { host: 'dev.localhost', cookie } })
    expect(before.statusCode).toBe(200)

    await deleteTuples(fgaClient, [{ user: `user:${sub}`, relation: 'member', object: `tenant:${devTenant.id}` }])
    const after = await app.inject({ method: 'GET', url: '/me/capabilities', headers: { host: 'dev.localhost', cookie } })
    expect(after.statusCode, 'removed member should be refused').toBe(401)
  })

  it('refuses to mint an API key for someone outside the tenant, and refuses one already minted', async () => {
    const outsider = await jwks.mint(INSIDER)
    const mint = await app.inject({
      method: 'POST', url: '/api-keys',
      headers: { host: `${OTHER_SLUG}.localhost`, authorization: `Bearer ${outsider}` },
      payload: { name: 'foothold' },
    })
    expect(mint.statusCode, 'minting should be refused').toBe(401)

    // A key minted earlier for a non-member is refused at use (the migration in
    // infra/openfga/migrate-nonmember-api-keys.ts also revokes it). The row is hashed like a real key so
    // the refusal is about membership.
    const plaintext = `wks_mblegacy_${'a'.repeat(32)}`
    const hash = createHash('sha256').update(plaintext).digest('hex')
    const [row] = await admin`
      INSERT INTO api_keys (tenant_id, owner_user_id, name, key_prefix, key_hash, scope)
      VALUES (${OTHER_ID}, ${INSIDER}, 'legacy foothold', 'mblegacy', ${hash}, 'write')
      RETURNING id` as unknown as { id: string }[]
    const used = await app.inject({
      method: 'GET', url: '/me/capabilities',
      headers: { host: `${OTHER_SLUG}.localhost`, authorization: `Bearer ${plaintext}` },
    })
    expect(used.statusCode, 'existing key should be refused').toBe(401)
    await admin`DELETE FROM api_keys WHERE id = ${row.id}`
  })

  it('applies to principals from a registered auth provider', async () => {
    // Providers run before the OIDC branch, so the check must apply after both.
    registerAuthProvider({ name: 'tmember-dummy', verify: async (token) => (token === 'tmember-vouched' ? { sub: 'tmember-outsider', groups: [] } : null) })
    const res = await get('/me/capabilities', 'dev.localhost', 'tmember-vouched')
    expect(res.statusCode, 'non-member from a provider should be refused').toBe(401)
    resetAuthProviders()
  })
})
