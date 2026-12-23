// GET /billing/usage `openDocuments`: the number of rooms open now, separate from `resources` and
// `storage`. The field is null when TENANT_MAX_OPEN_DOCS is unset. `used: null` means configured but
// not measurable (here, no collab pod is listening on the real Valkey).
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { buildApp } from '../app.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import type { Tenant } from '@wikistead/types'

const ADMIN = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
let app: FastifyInstance
let tenant: Tenant
let db: TenantDb
const originalCap = process.env.TENANT_MAX_OPEN_DOCS

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  app = await buildApp()
  await app.ready()
}, 60_000)

afterEach(() => {
  if (originalCap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS
  else process.env.TENANT_MAX_OPEN_DOCS = originalCap
})

afterAll(async () => {
  await app?.close()
  await db.release()
  await admin.end()
  await pool.end()
}, 60_000)

const get = () => app.inject({ method: 'GET', url: '/billing/usage', headers: ADMIN })

describe('GET /billing/usage openDocuments field', () => {
  it('is null when TENANT_MAX_OPEN_DOCS is unset', async () => {
    delete process.env.TENANT_MAX_OPEN_DOCS
    const body = (await get()).json()
    expect(body.openDocuments).toBeNull()
  })

  it('reports used as null when no collab pod answers', async () => {
    process.env.TENANT_MAX_OPEN_DOCS = '5'
    const body = (await get()).json()
    expect(body.openDocuments).not.toBeNull()
    expect(body.openDocuments.allowance).toBe(5)
    expect(body.openDocuments.used).toBeNull()
  })

  it('is a top-level sibling of resources and storage', async () => {
    process.env.TENANT_MAX_OPEN_DOCS = '5'
    const body = (await get()).json()
    expect(body.resources.some((r: { resource: string }) => r.resource === 'openDocuments')).toBe(false)
    expect(body).toHaveProperty('storage')
    expect(body).toHaveProperty('openDocuments')
    expect(body.storage).not.toHaveProperty('openDocuments')
  })

  it('treats an invalid cap (1e20) as unset, like the collab server', async () => {
    process.env.TENANT_MAX_OPEN_DOCS = '1e20'
    const body = (await get()).json()
    expect(body.openDocuments).toBeNull()
  })

  it('carries no price or cap constant', async () => {
    process.env.TENANT_MAX_OPEN_DOCS = '5'
    const text = JSON.stringify((await get()).json().openDocuments)
    expect(text).not.toMatch(/price|amount_due|currency|usd|jpy/i)
  })
})
