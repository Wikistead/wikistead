// Members list and disconnect their own MCP apps. Another member's or workspace's connection is a 404,
// only a browser session may ask, and a disconnect kills the access and refresh tokens at once.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import postgres from 'postgres'
import { mintGuestToken, mintMcpAccessToken } from '@wikistead/auth'
import { currentAuthzScope, runInAuthzScope, writeTuples, deleteTuples, fgaClient } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { authenticateMcpRequest } from '../auth/mcp-request-auth.js'
import { redeemAndRotate, listConnectedApps } from '../auth/mcp-oauth-refresh.js'
import { withConnectedApp } from '../audit/sink.js'
import { createApiKey } from '../routes/api-keys.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { memberTuples } from './helpers/membership.js'
import { mintConnectedMcpToken, seedMcpConnection } from './helpers/mcp-connection.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const SECRET = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }
const ME = 'dev-user'
const OTHER = 'connapps-other'
let app: FastifyInstance
let A: PrivateTenant
let B: PrivateTenant
let dbA: TenantDb
let meSid: string
let otherSid: string

interface AppRow { clientId: string; name: string | null; hosts: string[]; access: string; connectedAt: string; lastUsedAt: string }

const browser = (t: PrivateTenant, sid: string, site = 'same-origin') =>
  ({ host: t.H.host, cookie: `${SESSION_COOKIE}=${sid}`, 'sec-fetch-site': site })
const list = async (t: PrivateTenant, sid: string): Promise<AppRow[]> => {
  const res = await app.inject({ method: 'GET', url: '/me/connected-apps', headers: browser(t, sid) })
  expect(res.statusCode, res.body).toBe(200)
  return (res.json() as { apps: AppRow[] }).apps
}
const disconnect = (clientId: string, headers: Record<string, string>) =>
  app.inject({ method: 'DELETE', url: `/me/connected-apps/${encodeURIComponent(clientId)}`, headers })
const mcp = async (t: PrivateTenant, bearer: string) =>
  (await app.inject({
    method: 'POST', url: '/mcp', headers: { host: t.H.host, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })).statusCode
const registerClient = (tenantId: string, clientId: string, name: string | null, uris = ['https://app.example/cb']) =>
  admin`INSERT INTO mcp_oauth_clients (tenant_id, client_id, redirect_uris, client_name) VALUES (${tenantId}, ${clientId}, ${admin.array(uris)}, ${name})`
const liveRows = async (tenantId: string, sub: string, clientId: string) =>
  Number((await admin<{ n: string }[]>`SELECT count(*) AS n FROM mcp_oauth_refresh_tokens
    WHERE tenant_id = ${tenantId} AND sub = ${sub} AND client_id = ${clientId} AND revoked_at IS NULL`)[0]!.n)

beforeAll(async () => {
  A = await privateTenant(admin, 'tconna')
  B = await privateTenant(admin, 'tconnb')
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${OTHER}, 'other@tconna.test', 'member') ON CONFLICT (tenant_id, sub) DO NOTHING`
  await writeTuples(fgaClient, memberTuples(A.id, [OTHER])).catch(() => {})
  app = await buildApp(); await app.ready()
  dbA = await acquireTenantDb({ id: A.id, slug: A.slug, plan: 'business', isolation: 'logical' } as Tenant)
  meSid = await createSession(app.valkey, { tenantId: A.id, sub: ME, door: 'local' })
  otherSid = await createSession(app.valkey, { tenantId: A.id, sub: OTHER, door: 'local' })
}, 180_000)

afterAll(async () => {
  await dbA.release()
  await deleteTuples(fgaClient, memberTuples(A.id, [OTHER])).catch(() => {})
  await A.dispose(); await B.dispose()
  await app.close(); await admin.end(); await pool.end()
}, 120_000)

describe('GET /me/connected-apps', () => {
  it("lists live apps in this workspace only, one row each, printing no credential", async () => {
    await registerClient(A.id, 'c-list', '\u202EClaude', ['https://claude.ai/cb', 'http://localhost:8123/cb'])
    const read = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-list' })
    const write = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read', 'write'], clientId: 'c-list' })
    await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-unnamed' })
    await seedMcpConnection(admin, { tenantId: A.id, sub: OTHER, scopes: ['read'], clientId: 'c-others' })
    await seedMcpConnection(admin, { tenantId: B.id, sub: ME, scopes: ['read'], clientId: 'c-elsewhere' })

    const rows = await list(A, meSid)
    expect(rows.map((r) => r.clientId).sort()).toEqual(['c-list', 'c-unnamed'])
    const claude = rows.find((r) => r.clientId === 'c-list')!
    expect(claude).toMatchObject({ name: 'Claude', hosts: ['claude.ai', 'localhost'], access: 'write' })
    expect(rows.find((r) => r.clientId === 'c-unnamed')).toMatchObject({ name: null, hosts: [], access: 'read' })

    const raw = (await app.inject({ method: 'GET', url: '/me/connected-apps', headers: browser(A, meSid) })).body
    for (const secret of [read.familyId, write.familyId, read.refreshToken, 'token_hash', 'c-others', 'c-elsewhere']) {
      expect(raw.includes(secret), secret).toBe(false)
    }
  })

  it('dates a connection from its first token and last refresh', async () => {
    const c = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-dated' })
    await admin`UPDATE mcp_oauth_refresh_tokens SET created_at = now() - interval '10 days' WHERE family_id = ${c.familyId}`
    const rotated = await redeemAndRotate(dbA, A.id, c.refreshToken, 'c-dated', 3600)
    expect(rotated.ok).toBe(true)
    const row = (await list(A, meSid)).find((r) => r.clientId === 'c-dated')!
    expect(Date.now() - Date.parse(row.connectedAt)).toBeGreaterThan(9 * 86_400_000)
    expect(Date.now() - Date.parse(row.lastUsedAt)).toBeLessThan(60_000)
  })

  it('leaves out an app whose connection has expired, which /mcp refuses too', async () => {
    const c = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-expired' })
    const token = await mintMcpAccessToken(SECRET, { tenantId: A.id, sub: ME, scopes: ['read'], groups: [], clientId: 'c-expired', familyId: c.familyId })
    expect(await mcp(A, token), 'live while the connection is').toBe(200)
    await admin`UPDATE mcp_oauth_refresh_tokens SET expires_at = now() - interval '1 minute' WHERE family_id = ${c.familyId}`
    expect((await list(A, meSid)).map((r) => r.clientId)).not.toContain('c-expired')
    expect(await mcp(A, token)).toBe(401)
  })
})

describe('DELETE /me/connected-apps/:clientId', () => {
  it('ends the app at its next call and leaves other apps alone', async () => {
    const c = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-cut' })
    const cut = await mintMcpAccessToken(SECRET, { tenantId: A.id, sub: ME, scopes: ['read'], groups: [], clientId: 'c-cut', familyId: c.familyId })
    const kept = await mintConnectedMcpToken(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-kept' })
    // The same app connected by another member stays connected.
    const sameAppOtherMember = await mintConnectedMcpToken(admin, { tenantId: A.id, sub: OTHER, scopes: ['read'], clientId: 'c-cut' })
    expect(await mcp(A, cut)).toBe(200)

    const res = await disconnect('c-cut', browser(A, meSid))
    expect(res.statusCode, res.body).toBe(204)

    expect(await mcp(A, cut), 'the access token still had minutes to live').toBe(401)
    expect(await redeemAndRotate(dbA, A.id, c.refreshToken, 'c-cut', 3600)).toEqual({ ok: false, reason: 'invalid_grant' })
    expect((await list(A, meSid)).map((r) => r.clientId)).not.toContain('c-cut')
    expect(await mcp(A, kept), "the member's other app").toBe(200)
    expect(await mcp(A, sameAppOtherMember), "another member's connection to the same app").toBe(200)
    expect((await disconnect('c-cut', browser(A, meSid))).statusCode, 'a second press finds nothing').toBe(404)
  })

  it('is mailed about, once', async () => {
    await admin`DELETE FROM email_outbox WHERE tenant_id = ${A.id} AND class = 'app_disconnected'`
    await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-audited' })
    expect((await disconnect('c-audited', browser(A, meSid))).statusCode).toBe(204)
    const mail = await admin`SELECT member_sub FROM email_outbox WHERE tenant_id = ${A.id} AND class = 'app_disconnected'`
    expect(mail.map((m) => m.member_sub)).toEqual([ME])
  })

  it("another member's app is 404 and stays connected", async () => {
    const theirs = await mintConnectedMcpToken(admin, { tenantId: A.id, sub: OTHER, scopes: ['read'], clientId: 'c-theirs' })
    const res = await disconnect('c-theirs', browser(A, meSid))
    const never = await disconnect('c-never-existed', browser(A, meSid))
    expect(res.statusCode).toBe(404)
    expect(res.body, 'indistinguishable from an id that never existed').toBe(never.body)
    expect(await liveRows(A.id, OTHER, 'c-theirs')).toBe(1)
    expect(await mcp(A, theirs)).toBe(200)
    // The owner can still end it.
    expect((await disconnect('c-theirs', browser(A, otherSid))).statusCode).toBe(204)
  })

  it("the caller's own app in another workspace is 404 and stays connected", async () => {
    const there = await mintConnectedMcpToken(admin, { tenantId: B.id, sub: ME, scopes: ['read'], clientId: 'c-there' })
    expect((await disconnect('c-there', browser(A, meSid))).statusCode).toBe(404)
    expect(await liveRows(B.id, ME, 'c-there')).toBe(1)
    expect(await mcp(B, there)).toBe(200)
    // This workspace's session is not a session at the other one either.
    expect((await disconnect('c-there', browser(B, meSid))).statusCode).toBeGreaterThanOrEqual(401)
    expect(await liveRows(B.id, ME, 'c-there')).toBe(1)
  })
})

describe('only a browser session of this origin is accepted', () => {
  const both = async (headers: Record<string, string>, base = '') => {
    const get = await app.inject({ method: 'GET', url: `${base}/me/connected-apps`, headers })
    const del = await app.inject({ method: 'DELETE', url: `${base}/me/connected-apps/c-untouched`, headers })
    return [get.statusCode, del.statusCode]
  }
  beforeAll(async () => { await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-untouched' }) })
  const untouched = async () => expect(await liveRows(A.id, ME, 'c-untouched'), 'nothing was disconnected').toBe(1)

  it("answers 404 to a write API key of the same member", async () => {
    const key = await createApiKey(dbA, { tenantId: A.id, plan: 'business', ownerUserId: ME, name: 'kconnapps', scope: 'write' })
    const auth = { host: A.H.host, authorization: `Bearer ${key.plaintext}`, 'sec-fetch-site': 'same-origin' }
    expect((await app.inject({ method: 'GET', url: '/v1/spaces', headers: auth })).statusCode, 'the key works').toBe(200)
    // Keys authenticate only under /v1, so /v1 must refuse them itself.
    expect(await both(auth)).toEqual([401, 401])
    expect(await both(auth, '/v1')).toEqual([404, 404])
    await untouched()
  })

  it('refuses a guest share token', async () => {
    const guest = await mintGuestToken(SECRET, { tenantId: A.id, shareLinkId: 'sl', resource: { type: 'page', id: 'p' }, capability: 'edit' })
    for (const status of await both({ host: A.H.host, authorization: `Bearer ${guest}`, 'sec-fetch-site': 'same-origin' })) {
      expect([401, 403, 404]).toContain(status)
    }
    await untouched()
  })

  it("the connected app's own token is refused", async () => {
    const token = await mintConnectedMcpToken(admin, { tenantId: A.id, sub: ME, scopes: ['read', 'write'], clientId: 'c-self' })
    expect(await mcp(A, token), 'the token works where it belongs').toBe(200)
    expect(await both({ host: A.H.host, authorization: `Bearer ${token}`, 'sec-fetch-site': 'same-origin' })).toEqual([401, 401])
    await untouched()
  })

  it('answers 403 to a request from a sibling subdomain', async () => {
    expect(await both(browser(A, meSid, 'same-site'))).toEqual([403, 403])
    await untouched()
  })
})

describe('an access token must name a live connection of its own subject', () => {
  const legacy = async () => {
    // Tokens signed before the two id claims existed.
    const { SignJWT } = await import('jose')
    return new SignJWT({ tenantId: A.id, sub: ME, scopes: ['read'], groups: [] }).setProtectedHeader({ alg: 'HS256', typ: 'mcp+jwt' })
      .setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(process.env.GUEST_TOKEN_SECRET!))
  }

  it('a token without the ids is refused, but its refresh token works', async () => {
    const c = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-old' })
    expect(await mcp(A, await legacy())).toBe(401)
    const res = await app.inject({
      method: 'POST', url: '/mcp/oauth/token', headers: { host: A.H.host, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refreshToken, client_id: 'c-old' }).toString(),
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(await mcp(A, (res.json() as { access_token: string }).access_token), 'one refresh, no new approval').toBe(200)
  })

  it.each([
    ["another member's connection", OTHER, 'c-x', undefined],
    ['a connection to another app', ME, 'c-y', 'c-x'],
  ] as const)('%s does not vouch for it', async (_n, owner, clientId, claimed) => {
    const c = await seedMcpConnection(admin, { tenantId: A.id, sub: owner, scopes: ['read'], clientId })
    const forged = await mintMcpAccessToken(SECRET, { tenantId: A.id, sub: ME, scopes: ['read'], groups: [], clientId: claimed ?? clientId, familyId: c.familyId })
    expect(await mcp(A, forged)).toBe(401)
  })

  it('a row a racing refresh inserted after the disconnect does not bring the app back', async () => {
    // The race: the disconnect revoked the row it saw, and the rotation committed one it did not.
    const c = await seedMcpConnection(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-race' })
    await admin`INSERT INTO mcp_oauth_refresh_tokens (tenant_id, token_hash, family_id, client_id, sub, scopes, expires_at, used_at, revoked_at)
      VALUES (${A.id}, ${`h-${c.familyId}`}, ${c.familyId}, 'c-race', ${ME}, '{read}', now() + interval '1 day', now(), now())`
    const token = await mintMcpAccessToken(SECRET, { tenantId: A.id, sub: ME, scopes: ['read'], groups: [], clientId: 'c-race', familyId: c.familyId })
    expect(await mcp(A, token)).toBe(401)
    expect((await listConnectedApps(dbA, A.id, ME)).map((r) => r.clientId)).not.toContain('c-race')
    expect(await redeemAndRotate(dbA, A.id, c.refreshToken, 'c-race', 3600)).toEqual({ ok: false, reason: 'invalid_grant' })
    expect(await liveRows(A.id, ME, 'c-race'), 'and the straggler is burned').toBe(0)
  })
})

describe('the audit log names the app', () => {
  it('marks what a connected app\'s request does while the person stays the actor', async () => {
    const token = await mintConnectedMcpToken(admin, { tenantId: A.id, sub: ME, scopes: ['read'], clientId: 'c-actor' })
    const req = { headers: { authorization: `Bearer ${token}` }, db: dbA } as unknown as FastifyRequest
    await runInAuthzScope({ restriction: null }, async () => {
      await authenticateMcpRequest(req, A.id)
      expect(currentAuthzScope()?.mcpClientId).toBe('c-actor')
      expect(withConnectedApp({ actor: `user:${ME}`, action: 'page.trashed', changes: { role_name: { from: 'a', to: 'b' } } })).toEqual({
        actor: `user:${ME}`, action: 'page.trashed', changes: { role_name: { from: 'a', to: 'b' }, connected_app: { from: null, to: 'c-actor' } },
      })
      expect(withConnectedApp({ actor: 'system', action: 'x' }), 'a principal no app can be behind').toEqual({ actor: 'system', action: 'x' })
    })
    expect(withConnectedApp({ actor: `user:${ME}`, action: 'x' }), 'by hand').toEqual({ actor: `user:${ME}`, action: 'x' })
  })
})
