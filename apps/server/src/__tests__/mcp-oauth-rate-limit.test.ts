// OAuth calls to /mcp are rate limited per person and connected app, in the tenant bucket API keys use.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UNLIMITED, registerEntitlementsResolver, resetEntitlementsResolver } from '@wikistead/entitlements'
import { API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'
import { mcpFixture, oauthToken, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let ada: string
let bob: string
beforeAll(async () => {
  f = await mcpFixture('tmcprate')
  ada = await f.member('Ada')
  bob = await f.member('Bob')
}, 60_000)
afterAll(async () => { resetEntitlementsResolver(); await f?.close() }, 60_000)
beforeEach(async () => {
  resetEntitlementsResolver()
  const keys = [...await f.valkey.keys(`mcp-rl:app:${f.tenant.id}:*`), `apikey-rl:tenant:${f.tenant.id}`]
  await f.valkey.del(...keys)
})

const limits = (perKey: number, perTenant: number) => registerEntitlementsResolver(() => ({ ...UNLIMITED, apiRateLimit: { perKey, perTenant } }))
const token = (sub: string) => oauthToken(f, sub, ['read'])
const call = async (bearer: string) => f.app.inject({
  method: 'POST', url: '/mcp', headers: { host: f.tenant.H.host, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
})

describe('OAuth calls to /mcp are rate limited', () => {
  it('answers 429 with Retry-After once the person is over the limit, and only that person', async () => {
    limits(2, 100)
    const t = await token(ada)
    expect((await call(t)).statusCode).toBe(200)
    expect((await call(t)).statusCode).toBe(200)
    const refused = await call(t)
    expect(refused.statusCode).toBe(429)
    expect(refused.headers['retry-after']).toBe(String(API_RATE_LIMIT_WINDOW_S))
    expect(refused.json()).toMatchObject({ code: 'rate_limited' })
    expect((await call(await token(bob))).statusCode).toBe(200)
  })

  it('shares the tenant bucket with API keys', async () => {
    limits(100, 2)
    const key = await f.key(bob)
    expect((await f.rpc(key, 'tools/list')).status).toBe(200)
    expect((await f.rpc(key, 'tools/list')).status).toBe(200)
    expect((await call(await token(ada))).statusCode).toBe(429)
  })

  it('an API key over the limit keeps its uniform 401', async () => {
    limits(1, 100)
    const key = await f.key(ada)
    await f.valkey.del(...await f.valkey.keys('apikey-rl:key:*'))
    expect((await f.rpc(key, 'tools/list')).status).toBe(200)
    expect((await f.rpc(key, 'tools/list')).status).toBe(401)
  })
})
