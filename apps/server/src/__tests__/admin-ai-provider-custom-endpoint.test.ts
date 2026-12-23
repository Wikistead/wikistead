// The operator flag is read at module load, hence the mock of ai/custom-endpoint-flag.ts and a separate app.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'

const FLAG_MODULE = '../ai/custom-endpoint-flag.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const HOST = 'dev.localhost'
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const H = { host: HOST, authorization: 'Bearer dev-token' }

let app: FastifyInstance
let db: TenantDb

beforeAll(async () => {
  vi.resetModules()
  vi.doMock(FLAG_MODULE, () => ({ AI_CUSTOM_ENDPOINT_ALLOWED: true }))
  const { buildApp } = await import('../app.js')
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
}, 30_000)

afterAll(async () => {
  await app.close()
  await db.release()
  await admin.end()
  vi.doUnmock(FLAG_MODULE)
  vi.resetModules()
}, 30_000)

afterEach(async () => {
  await admin`DELETE FROM ai_provider_configs WHERE tenant_id = ${TENANT}`.catch(() => {})
})

const getCfg = () => app.inject({ method: 'GET', url: '/admin/ai-provider', headers: H })
const putCfg = (body: unknown) =>
  app.inject({ method: 'PUT', url: '/admin/ai-provider', headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify(body) })

describe('PUT /admin/ai-provider: openai-compatible, AI_ALLOW_CUSTOM_ENDPOINT on', () => {
  it('accepts the request that is refused with the flag off', async () => {
    const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    expect(r.statusCode).toBe(200)
  })

  it('still reads the old base_url spelling with Deprecation and Sunset headers', async () => {
    const old = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', base_url: 'http://localhost:11434/v1' })
    expect(old.statusCode).toBe(200)
    expect(old.json()).toEqual({ provider: 'openai-compatible', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    expect(old.headers.deprecation).toBe('@1796860800')
    expect(old.headers.sunset).toMatch(/GMT$/)
    const current = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    expect(current.statusCode).toBe(200)
    expect(current.headers.deprecation, 'the camelCase spelling carries no deprecation').toBeUndefined()
    expect(current.headers.sunset).toBeUndefined()
  })

  it('creates a row and GET reports provider/model/base_url, never the key', async () => {
    await putCfg({ provider: 'openai-compatible', apiKey: 'sk-real', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    const r = await getCfg()
    expect(r.json()).toEqual({ provider: 'openai-compatible', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    expect(JSON.stringify(r.json())).not.toContain('sk-real')
  })

  it('requires base_url for openai-compatible', async () => {
    const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3' })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toMatchObject({ error: 'baseUrl is required for openai-compatible', code: 'base_url_required' })
  })

  it('rejects a malformed base_url', async () => {
    const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', baseUrl: 'not a url' })
    expect(r.statusCode).toBe(400)
  })

  it('rejects a non-http(s) base_url scheme', async () => {
    const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', baseUrl: 'ftp://example.com' })
    expect(r.statusCode).toBe(400)
  })

  it('accepts a private http base_url such as Ollama\'s default', async () => {
    const r = await putCfg({ provider: 'openai-compatible', apiKey: 'k', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    expect(r.statusCode).toBe(200)
  })

  it('refuses a base_url change without apiKey so the key never goes to a new destination', async () => {
    await putCfg({ provider: 'openai-compatible', apiKey: 'sk-original', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    const before = (await admin<{ api_key_enc: string }[]>`SELECT api_key_enc FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!

    const r = await putCfg({ provider: 'openai-compatible', model: 'llama3', baseUrl: 'http://localhost:9999/v1' }) // no apiKey, different base_url
    expect(r.statusCode).toBe(400)

    const after = (await admin<{ api_key_enc: string; base_url: string }[]>`SELECT api_key_enc, base_url FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!
    expect(after.api_key_enc).toBe(before.api_key_enc) // untouched
    expect(after.base_url).toBe('http://localhost:11434/v1') // unchanged
  })

  it('allows omitting apiKey when the destination is unchanged', async () => {
    await putCfg({ provider: 'openai-compatible', apiKey: 'sk-original', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    const r = await putCfg({ provider: 'openai-compatible', model: 'llama3-new', baseUrl: 'http://localhost:11434/v1' }) // same base_url, no apiKey
    expect(r.statusCode).toBe(200)
  })

  it('refuses a provider change without apiKey', async () => {
    await putCfg({ provider: 'anthropic', apiKey: 'sk-anthropic', model: 'claude-x' })
    const r = await putCfg({ provider: 'openai-compatible', model: 'llama3', baseUrl: 'http://localhost:11434/v1' }) // no apiKey
    expect(r.statusCode).toBe(400)
  })

  it('clears base_url when switching away from openai-compatible', async () => {
    await putCfg({ provider: 'openai-compatible', apiKey: 'sk-x', model: 'llama3', baseUrl: 'http://localhost:11434/v1' })
    await putCfg({ provider: 'anthropic', apiKey: 'sk-y', model: 'claude-x' })
    const row = (await admin<{ base_url: string | null }[]>`SELECT base_url FROM ai_provider_configs WHERE tenant_id = ${TENANT}`)[0]!
    expect(row.base_url).toBeNull()
  })
})
