import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory, type AIProviderConfig } from '@wikistead/hooks'
import { hasAiProviderConfig, getAIProviderForTenant } from '../ai/provider-resolver.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { encryptSecret } from '../auth/secret-crypto.js'
import { fgaClient, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import IORedis from 'ioredis'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
let db: TenantDb, app: FastifyInstance

const getCfg = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/admin/ai-provider', headers })
const putCfg = (body: unknown, headers: Record<string, string>) =>
  app.inject({ method: 'PUT', url: '/admin/ai-provider', headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) })
const delCfg = (headers: Record<string, string>) => app.inject({ method: 'DELETE', url: '/admin/ai-provider', headers })
const H = { host: HOST, authorization: 'Bearer dev-token' }

beforeAll(async () => {
  db = await acquireTenantDb(asTenant(TENANT))
  app = await buildApp(); await app.ready()
}, 30_000)
afterEach(async () => {
  resetAIProviderFactory()
  await admin`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})
})
afterAll(async () => { await app.close(); await db.release(); await valkey.quit(); await admin.end(); await pool.end() }, 30_000)

describe('GET/PUT/DELETE /admin/ai-provider', () => {
  it('GET returns null when unconfigured', async () => {
    const r = await getCfg(H)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toBeNull()
  })

  it('PUT with an unlisted provider is refused (closed enum, no SSRF)', async () => {
    const r = await putCfg({ provider: 'custom-endpoint', apiKey: 'k' }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('invalid_provider')
  })

  it('PUT with apiKey: null is refused because clearing uses DELETE', async () => {
    const r = await putCfg({ provider: 'anthropic', apiKey: null }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('api_key_null')
  })

  it('PUT with a non-string apiKey is refused with 400', async () => {
    const r = await putCfg({ provider: 'anthropic', apiKey: 12345, model: 'claude-x' }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('api_key_invalid')
  })

  it('PUT with no model is refused', async () => {
    const r = await putCfg({ provider: 'anthropic', apiKey: 'k' }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ error: 'model is required', code: 'model_required' })
  })

  it('PUT with no apiKey and no existing row is refused', async () => {
    const r = await putCfg({ provider: 'anthropic', model: 'claude-x' }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('api_key_required')
  })

  it('a first-time PUT creates the row, and GET reports provider/model but never the key', async () => {
    const put = await putCfg({ provider: 'anthropic', apiKey: 'sk-real-key-value', model: 'claude-x' }, H)
    expect(put.statusCode).toBe(200)
    expect(put.json()).toEqual({ provider: 'anthropic', model: 'claude-x' })
    expect(JSON.stringify(put.json())).not.toContain('sk-real-key-value')

    const get = await getCfg(H)
    expect(get.json()).toEqual({ provider: 'anthropic', model: 'claude-x' })
    expect(JSON.stringify(get.json())).not.toContain('sk-real-key-value')

    const row = (await admin<{ api_key_enc: string }[]>`SELECT api_key_enc FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!
    expect(row.api_key_enc).not.toContain('sk-real-key-value') // stored encrypted
  })

  it('keeps the existing encrypted key when an update omits apiKey', async () => {
    await putCfg({ provider: 'anthropic', apiKey: 'sk-original', model: 'claude-x' }, H)
    const before = (await admin<{ api_key_enc: string }[]>`SELECT api_key_enc FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!

    const update = await putCfg({ provider: 'anthropic', model: 'claude-new' }, H) // no apiKey
    expect(update.statusCode).toBe(200)
    expect(update.json()).toEqual({ provider: 'anthropic', model: 'claude-new' })

    const after = (await admin<{ api_key_enc: string }[]>`SELECT api_key_enc FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!
    expect(after.api_key_enc).toBe(before.api_key_enc)
  })

  it('a PUT with a real apiKey replaces the encrypted value', async () => {
    await putCfg({ provider: 'anthropic', apiKey: 'sk-original', model: 'claude-x' }, H)
    const before = (await admin<{ api_key_enc: string }[]>`SELECT api_key_enc FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!
    await putCfg({ provider: 'anthropic', apiKey: 'sk-rotated', model: 'claude-x' }, H)
    const after = (await admin<{ api_key_enc: string }[]>`SELECT api_key_enc FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!
    expect(after.api_key_enc).not.toBe(before.api_key_enc)
  })

  it('an oversized model is refused', async () => {
    const r = await putCfg({ provider: 'anthropic', apiKey: 'k', model: 'x'.repeat(201) }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('model_invalid')
  })

  it('a model with a control character is refused', async () => {
    const r = await putCfg({ provider: 'anthropic', apiKey: 'k', model: 'claude\x00x' }, H)
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('model_invalid')
  })

  it('DELETE removes the row and a later GET reads null again', async () => {
    await putCfg({ provider: 'anthropic', apiKey: 'k', model: 'claude-x' }, H)
    const del = await delCfg(H)
    expect(del.statusCode).toBe(204)
    expect((await getCfg(H)).json()).toBeNull()
  })

  // AI_ALLOW_CUSTOM_ENDPOINT is read once at module load (ai/custom-endpoint-flag.ts).
  describe('openai-compatible / gemini', () => {
    it('PUT gemini works with no base_url (fixed host, no operator gate)', async () => {
      const r = await putCfg({ provider: 'gemini', apiKey: 'k', model: 'gemini-x' }, H)
      expect(r.statusCode).toBe(200)
      expect(r.json()).toEqual({ provider: 'gemini', model: 'gemini-x' })
    })

    it('PUT gemini with a base_url is refused (base_url is openai-compatible-only)', async () => {
      const r = await putCfg({ provider: 'gemini', apiKey: 'k', model: 'gemini-x', baseUrl: 'https://x.example' }, H)
      expect(r.statusCode).toBe(400)
      expect(r.json().code).toBe('base_url_not_allowed')
    })

    it('PUT openai-compatible without AI_ALLOW_CUSTOM_ENDPOINT is a 400 naming the flag', async () => {
      // The flag is unset in .env.server-test.
      const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', baseUrl: 'https://api.example.com/v1' }, H)
      expect(r.statusCode).toBe(400)
      expect(r.json()).toMatchObject({ error: 'openai-compatible requires AI_ALLOW_CUSTOM_ENDPOINT to be set by the operator', code: 'custom_endpoint_disabled' })
    })

    it('PUT openai-compatible without a base_url is refused', async () => {
      const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3' }, H)
      expect(r.statusCode).toBe(400)
    })
  })

  it('refuses an unauthenticated request with 401', async () => {
    const r = await app.inject({ method: 'GET', url: '/admin/ai-provider', headers: { host: HOST } })
    expect(r.statusCode).toBe(401)
  })

  it('refuses a non-admin member read, write and delete with 403', async () => {
    // The sub must be a tenant member, or the request would be a 401.
    await ensureMembers(TENANT, ['ai-provider-nonadmin'])
    const sid = await createSession(valkey, { tenantId: TENANT, sub: 'ai-provider-nonadmin' })
    const cookieHeaders = { host: HOST, cookie: `${SESSION_COOKIE}=${sid}` }
    try {
      const read = await getCfg(cookieHeaders)
      expect(read.statusCode).toBe(403)
      expect(read.json()).toMatchObject({ code: 'admin_required', error: 'admin only' }) // legacy `error` member kept
      expect((await putCfg({ provider: 'anthropic', apiKey: 'k' }, cookieHeaders)).statusCode).toBe(403)
      expect((await delCfg(cookieHeaders)).statusCode).toBe(403)
    } finally {
      await deleteTuples(fgaClient, memberTuples(TENANT, ['ai-provider-nonadmin'])).catch(() => {})
    }
  })
})

describe('hasAiProviderConfig / getAIProviderForTenant', () => {
  it('both resolve to false/null when no factory is registered, regardless of a BYOK row', async () => {
    await admin`INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc) VALUES (${TENANT}, 'anthropic', 'enc')
                ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic'`
    expect(await hasAiProviderConfig(db)).toBe(false)
    expect(await getAIProviderForTenant(db)).toBeNull()
  })

  it('both resolve to false/null when a factory is registered but this tenant has no row', async () => {
    registerAIProviderFactory((c: AIProviderConfig) => ({ name: c.provider, complete: async () => ({ text: '' }) }))
    expect(await hasAiProviderConfig(db)).toBe(false)
    expect(await getAIProviderForTenant(db)).toBeNull()
  })

  it('resolve to true/non-null only when both a factory and this tenant\'s row exist', async () => {
    registerAIProviderFactory((c: AIProviderConfig) => ({ name: c.provider, complete: async () => ({ text: '' }) }))
    const enc = encryptSecret('sk-unit-test-key')
    await admin`INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', ${enc}, 'claude-x')
                ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = ${enc}, model = 'claude-x'`
    expect(await hasAiProviderConfig(db)).toBe(true)
    const resolved = await getAIProviderForTenant(db)
    expect(resolved?.source).toBe('byok')
  })

  it('hasAiProviderConfig does not decrypt, so an undecryptable row still reads true', async () => {
    registerAIProviderFactory((c: AIProviderConfig) => ({ name: c.provider, complete: async () => ({ text: '' }) }))
    await admin`INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES (${TENANT}, 'anthropic', 'not-valid-ciphertext', 'claude-x')
                ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', api_key_enc = 'not-valid-ciphertext', model = 'claude-x'`
    expect(await hasAiProviderConfig(db)).toBe(true) // checks row and model only
    expect(await getAIProviderForTenant(db)).toBeNull() // decrypt fails closed
  })
})

describe('under RLS a tenant cannot read or decrypt another tenant\'s BYOK config', () => {
  let t1: PrivateTenant, t2: PrivateTenant, dbT1: TenantDb, dbT2: TenantDb

  beforeAll(async () => {
    t1 = await privateTenant(admin, 'aiprov1')
    t2 = await privateTenant(admin, 'aiprov2')
    dbT1 = await acquireTenantDb(asTenant(t1.id))
    dbT2 = await acquireTenantDb(asTenant(t2.id))
  }, 30_000)
  afterAll(async () => {
    await admin`DELETE FROM ai_provider_configs WHERE tenant_id IN (${t1.id}, ${t2.id})`.catch(() => {})
    await dbT1.release(); await dbT2.release()
    await t1.dispose(); await t2.dispose()
  }, 30_000)

  it('a PUT on tenant 1, read through tenant 2\'s connection, is invisible', async () => {
    const put = await putCfg({ provider: 'anthropic', apiKey: 'sk-t1-secret', model: 'claude-x' }, t1.H)
    expect(put.statusCode).toBe(200)

    const [rowViaT2] = await dbT2.sql<{ provider: string }[]>`SELECT provider FROM ai_provider_configs WHERE tenant_id = ${t1.id}`
    expect(rowViaT2).toBeUndefined() // hidden by RLS

    // The resolver for tenant 2 finds nothing either. A factory is registered, since without one
    // the resolver always returns null.
    registerAIProviderFactory((c: AIProviderConfig) => ({ name: c.provider, complete: async () => ({ text: '' }) }))
    expect(await getAIProviderForTenant(dbT2)).toBeNull()

    const getViaT2 = await getCfg(t2.H)
    expect(getViaT2.json()).toBeNull()
    const getViaT1 = await getCfg(t1.H)
    expect(getViaT1.json()).toEqual({ provider: 'anthropic', model: 'claude-x' })
  })
})
