import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, afterAll } from 'vitest'
import IORedis from 'ioredis'
import {
  savePendingAuthorize, consumePendingAuthorize, saveAuthCode, consumeAuthCode, redirectWithParams,
} from '../auth/mcp-oauth-store.js'

const valkey = new IORedis(TEST_VALKEY_URL)
afterAll(async () => { await valkey.quit() })

describe('redirectWithParams', () => {
  it('appends code+state, preserves existing query, encodes values', () => {
    expect(redirectWithParams('https://claude.ai/cb', { code: 'abc', state: 's 1' }))
      .toBe('https://claude.ai/cb?code=abc&state=s+1')
    expect(redirectWithParams('https://claude.ai/cb?x=1', { code: 'abc' }))
      .toBe('https://claude.ai/cb?x=1&code=abc')
    // undefined values are skipped (no `state=undefined`).
    expect(redirectWithParams('https://claude.ai/cb', { error: 'invalid_request', state: undefined }))
      .toBe('https://claude.ai/cb?error=invalid_request')
  })
})

describe('pending-authorize store consumes once', () => {
  it('returns the request on the first consume and null on the second (GETDEL, no replay)', async () => {
    const id = `t_${Date.now()}_p`
    await savePendingAuthorize(valkey, id, { clientId: 'mcp_x', redirectUri: 'https://c/cb', codeChallenge: 'ch', scopes: ['read'], state: 's', tenantId: 'tenant_dev', flowNonce: 'nonce1', iss: 'https://tenant.example' })
    const first = await consumePendingAuthorize(valkey, id)
    expect(first).toMatchObject({ clientId: 'mcp_x', redirectUri: 'https://c/cb', tenantId: 'tenant_dev', flowNonce: 'nonce1', iss: 'https://tenant.example' })
    expect(await consumePendingAuthorize(valkey, id)).toBeNull() // consumed
    expect(await consumePendingAuthorize(valkey, '')).toBeNull()
  })
})

describe('auth-code store consumes once', () => {
  it('returns the code binding on the first consume and null on the second', async () => {
    const code = `t_${Date.now()}_c`
    await saveAuthCode(valkey, code, { sub: 'u1', tenantId: 'tenant_dev', clientId: 'mcp_x', redirectUri: 'https://c/cb', codeChallenge: 'ch', scopes: ['read', 'write'], groups: [] })
    const first = await consumeAuthCode(valkey, code)
    expect(first).toMatchObject({ sub: 'u1', clientId: 'mcp_x', codeChallenge: 'ch', scopes: ['read', 'write'] })
    expect(await consumeAuthCode(valkey, code)).toBeNull() // one-time
  })
})
