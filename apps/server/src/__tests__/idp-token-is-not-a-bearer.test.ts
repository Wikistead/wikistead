// A token from an identity provider is read inside a sign-in and nowhere else. Presented as a bearer it is
// refused like any unknown token, while every supported credential of the same person keeps working.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose'
import type { FastifyInstance } from 'fastify'
import IORedis from 'ioredis'
import { mintGuestToken, mintMemberCollabToken } from '@wikistead/auth'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { mcpFixture, oauthToken, type McpFixture } from './helpers/mcp-fixture.js'

const ISSUER = 'https://idp.removed-door.test/'
const saved = { OIDC_ISSUER: process.env.OIDC_ISSUER, OIDC_JWKS_URI: process.env.OIDC_JWKS_URI }
const valkey = new IORedis(TEST_VALKEY_URL)
let jwks: Server
let fetched = 0
let key: KeyLike
let f: McpFixture
let app: FastifyInstance
let member: string
let pageId: string

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  key = pair.privateKey as KeyLike
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'removed-door', alg: 'RS256', use: 'sig' }
  jwks = createServer((_req, res) => { fetched++; res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] })) })
  await new Promise<void>((done) => jwks.listen(0, '127.0.0.1', done))
  // What a deployment that used the removed settings may still have in its environment.
  process.env.OIDC_ISSUER = ISSUER
  process.env.OIDC_JWKS_URI = `http://127.0.0.1:${(jwks.address() as { port: number }).port}/jwks`
  f = await mcpFixture('tidpbearer')
  app = f.app
  member = await f.member('Member')
  pageId = await f.page(member, await f.space(member), 'Page', { published: 'body' })
  await f.grant([{ user: 'share_link:tidpbearer-link', relation: 'view_direct', object: `page:${pageId}` }])
}, 60_000)
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  await f?.close()
  await valkey.quit()
  await new Promise<void>((done) => jwks.close(() => done()))
}, 60_000)

const idpToken = (claims: Record<string, unknown> = {}) => new SignJWT(claims)
  .setProtectedHeader({ alg: 'RS256', kid: 'removed-door' })
  .setIssuer(ISSUER).setSubject(member).setIssuedAt().setExpirationTime('5m').sign(key)
const send = (method: 'GET' | 'POST', url: string, headers: Record<string, string>, payload?: object) =>
  app.inject({ method, url, headers: { host: f.tenant.H.host, ...headers }, ...(payload ? { payload } : {}) })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

describe('a correctly signed token from the configured issuer', () => {
  it('is refused with the answer any unknown token gets, for a real member', async () => {
    const tokens = [await idpToken(), await idpToken({ tenant: f.tenant.id }), await idpToken({ aud: 'wikistead' })]
    for (const [method, url, body] of [['GET', '/me/capabilities'], ['GET', '/v1/spaces'], ['POST', '/spaces', { name: 'x' }], ['GET', `/pages/${pageId}`]] as const) {
      const unknown = await send(method, url, bearer('not-a-token'), body)
      expect(unknown.statusCode).toBe(401)
      for (const token of tokens) {
        const res = await send(method, url, bearer(token), body)
        expect([url, res.statusCode, res.body]).toEqual([url, 401, unknown.body])
      }
    }
    expect(fetched, 'its keys are never fetched').toBe(0)
  })

  it('is refused by MCP too', async () => {
    const res = await send('POST', '/mcp', { ...bearer(await idpToken()), 'content-type': 'application/json' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(res.statusCode).toBe(401)
  })
})

describe('the credentials that remain', () => {
  it('a session cookie, an API key, an MCP token, and a guest link all work for the same page', async () => {
    const cookie = `${SESSION_COOKIE}=${await createSession(valkey, { tenantId: f.tenant.id, sub: member })}`
    expect((await send('GET', `/pages/${pageId}`, { cookie })).statusCode, 'cookie').toBe(200)
    expect((await f.http(member, 'GET', `/pages/${pageId}`)).status, 'API key').toBe(200)
    const mcp = await send('POST', '/mcp', { ...bearer(await oauthToken(f, member)), 'content-type': 'application/json' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { pageId } } })
    expect([mcp.statusCode, mcp.body.includes('body')], 'MCP token').toEqual([200, true])
    const guest = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: f.tenant.id, shareLinkId: 'tidpbearer-link', resource: { type: 'page', id: pageId }, capability: 'view' })
    expect((await send('GET', `/pages/${pageId}/published`, bearer(guest))).statusCode, 'guest link').toBe(200)
  })

  it('the collaboration token works only in collaboration', async () => {
    const token = await mintMemberCollabToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: f.tenant.id, sub: member, groups: [] })
    expect((await send('GET', '/me/capabilities', bearer(token))).statusCode).toBe(401)
  })
})
