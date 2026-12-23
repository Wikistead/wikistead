import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { registerAIProviderFactory, resetAIProviderFactory } from '@wikistead/hooks'
import { setTenantAiEnabled } from '../routes/ai.js'
import type { Tenant } from '@wikistead/types'

let app: FastifyInstance
let db: TenantDb
const cap = () => app.inject({ method: 'GET', url: '/ai/capability', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
const seedByokRow = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES ('tenant_dev', 'anthropic', 'enc-placeholder', 'claude-x')
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', model = 'claude-x'`
// The write path refuses a row without a model, so seed one directly to check the read side too.
const seedByokRowNoModel = () => db.sql`
  INSERT INTO ai_provider_configs (tenant_id, provider, api_key_enc, model) VALUES ('tenant_dev', 'anthropic', 'enc-placeholder', NULL)
  ON CONFLICT (tenant_id) DO UPDATE SET provider = 'anthropic', model = NULL`
const deleteByokRow = () => db.sql`DELETE FROM ai_provider_configs WHERE tenant_id = 'tenant_dev'`.catch(() => {})

beforeAll(async () => { db = await acquireTenantDb({ id: 'tenant_dev', slug: 'dev', isolation: 'logical', plan: 'free' } as Tenant); app = await buildApp(); await app.ready() }, 30_000)
afterEach(async () => { resetAIProviderFactory(); await deleteByokRow() })
afterAll(async () => { await setTenantAiEnabled(db, 'tenant_dev', false).catch(() => {}); await app.close(); await db.release(); await pool.end() }, 30_000)

describe('GET /ai/capability', () => {
  it('is not available by default', async () => {
    const r = await cap()
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ entitled: true, configured: false, available: false })
  })

  // The flag-on case is in ai-capability-custom-endpoint.test.ts because the flag is read once at boot.
  it('reports customEndpointAllowed as false without exposing a key or address', async () => {
    const body = (await cap()).json()
    expect(body).toMatchObject({ customEndpointAllowed: false })
    expect(JSON.stringify(body)).not.toMatch(/apiKey|base_url|localhost|http/i)
  })

  it('is not configured with only a factory', async () => {
    registerAIProviderFactory(() => ({ name: 'test', complete: async () => ({ text: 'ok' }) }))
    expect((await cap()).json()).toMatchObject({ configured: false, available: false })
  })

  it('is not configured with only a provider row', async () => {
    await seedByokRow()
    expect((await cap()).json()).toMatchObject({ configured: false, available: false })
  })

  it('is available only once the tenant also enables AI', async () => {
    registerAIProviderFactory(() => ({ name: 'test', complete: async () => ({ text: 'ok' }) }))
    await seedByokRow()
    try {
      // configured but not enabled
      await setTenantAiEnabled(db, 'tenant_dev', false)
      expect((await cap()).json()).toMatchObject({ entitled: true, configured: true, tenantEnabled: false, available: false })
      await setTenantAiEnabled(db, 'tenant_dev', true)
      expect((await cap()).json()).toMatchObject({ entitled: true, configured: true, tenantEnabled: true, available: true })
    } finally {
      await setTenantAiEnabled(db, 'tenant_dev', false)
    }
  })

  it('is not configured when the row has no model', async () => {
    registerAIProviderFactory(() => ({ name: 'test', complete: async () => ({ text: 'ok' }) }))
    await seedByokRowNoModel()
    try {
      await setTenantAiEnabled(db, 'tenant_dev', true)
      expect((await cap()).json()).toMatchObject({ entitled: true, configured: false, tenantEnabled: true, available: false })
    } finally {
      await setTenantAiEnabled(db, 'tenant_dev', false)
    }
  })
})
