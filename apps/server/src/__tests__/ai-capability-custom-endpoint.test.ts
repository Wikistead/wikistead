// GET /ai/capability `customEndpointAllowed` with AI_ALLOW_CUSTOM_ENDPOINT on. The flag is read at
// boot, so this file mocks custom-endpoint-flag.ts and builds its own app.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'

const FLAG_MODULE = '../ai/custom-endpoint-flag.js'

let app: FastifyInstance
let db: TenantDb

beforeAll(async () => {
  vi.resetModules()
  vi.doMock(FLAG_MODULE, () => ({ AI_CUSTOM_ENDPOINT_ALLOWED: true }))
  const { buildApp } = await import('../app.js')
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb({ id: 'tenant_dev', slug: 'dev', isolation: 'logical', plan: 'free' } as Tenant)
}, 30_000)

afterAll(async () => {
  await app.close()
  await db.release()
  await pool.end()
  vi.doUnmock(FLAG_MODULE)
  vi.resetModules()
}, 30_000)

const cap = () => app.inject({ method: 'GET', url: '/ai/capability', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })

describe('GET /ai/capability with AI_ALLOW_CUSTOM_ENDPOINT on', () => {
  it('reports customEndpointAllowed as true', async () => {
    const r = await cap()
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ customEndpointAllowed: true })
  })
})
