// A recording stub checks that nothing reaches the provider unless the tenant is entitled, configured and
// opted in. Context scoping is in ai-context.test.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import { setTenantAiEnabled } from '../routes/ai.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import type { Tenant } from '@wikistead/types'

const valkey = new IORedis(TEST_VALKEY_URL)
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
let db: TenantDb, app: FastifyInstance

// Records whether, and with what, the provider was called.
const stub = { called: false, lastContext: undefined as string | undefined }
const recordingProvider = {
  name: 'recording',
  complete: async (input: { prompt: string; context?: string }) => {
    stub.called = true
    stub.lastContext = input.context
    return { text: 'stub-answer' }
  },
}

const seedByokRow = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${encryptSecret('sk-ai-ask-test-key')}, 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${encryptSecret('sk-ai-ask-test-key')}, model = 'claude-x'`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
  await valkey.del(`ai-rl:tenant:${TENANT}`) // deterministic rate bucket
  registerAIProviderFactory(() => recordingProvider)
  await seedByokRow() // "configured" also needs this tenant's own BYOK row
  await setTenantAiEnabled(db, TENANT, false)
}, 30_000)
afterAll(async () => {
  resetAIProviderFactory()
  await deleteByokRow()
  await setTenantAiEnabled(db, TENANT, false).catch(() => {})
  await app.close(); await db.release(); await valkey.quit(); await pool.end()
}, 30_000)

const ask = (body: unknown, auth = true) =>
  app.inject({ method: 'POST', url: '/ai/ask', headers: { host: HOST, 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer dev-token' } : {}) }, payload: JSON.stringify(body) })

describe('POST /ai/ask egress perimeter', () => {
  it('returns 403 and does not call the provider when the tenant has not opted in', async () => {
    stub.called = false
    await setTenantAiEnabled(db, TENANT, false)
    const res = await ask({ question: 'what is X?' })
    expect(res.statusCode).toBe(403)
    expect(stub.called).toBe(false)
  })

  it('answers via the provider when entitled, configured and opted in', async () => {
    stub.called = false
    await setTenantAiEnabled(db, TENANT, true)
    const res = await ask({ question: 'what is X?' })
    expect(res.statusCode).toBe(200)
    expect(res.json().answer).toBe('stub-answer')
    expect(stub.called).toBe(true) // egress happened only after full consent
    expect(typeof stub.lastContext).toBe('string') // context was assembled (FGA-scoped upstream)
  })

  it('returns 503 without calling a provider when no BYOK is configured', async () => {
    await setTenantAiEnabled(db, TENANT, true)
    await deleteByokRow()
    try {
      stub.called = false
      const res = await ask({ question: 'x' })
      expect(res.statusCode).toBe(503)
      expect(stub.called).toBe(false)
    } finally {
      await seedByokRow()
    }
  })

  it('returns 503 when a factory is registered but the tenant has no BYOK row', async () => {
    await setTenantAiEnabled(db, TENANT, true)
    resetAIProviderFactory()
    try {
      stub.called = false
      const res = await ask({ question: 'x' })
      expect(res.statusCode).toBe(503)
      expect(stub.called).toBe(false)
    } finally {
      registerAIProviderFactory(() => recordingProvider)
    }
  })

  it('returns 400 for an empty question and 401 when unauthenticated', async () => {
    await setTenantAiEnabled(db, TENANT, true)
    expect((await ask({ question: '   ' })).statusCode).toBe(400)
    expect((await ask({ question: 'x' }, false)).statusCode).toBe(401)
  })
})
