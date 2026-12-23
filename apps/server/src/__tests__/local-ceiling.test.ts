// The ceiling is read per call, so the env is narrowed for one block and restored after.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import type { FastifyInstance } from 'fastify'

const HOST = 'dev.localhost'
const anon = { host: HOST, origin: `http://${HOST}` }
const H = { host: HOST, authorization: 'Bearer dev-token' }

let app: FastifyInstance
let db: TenantDb
let savedCeiling: string | undefined

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb({ id: 'tenant_dev', slug: 'dev', plan: 'free', isolation: 'logical' } as Tenant)
  savedCeiling = process.env.LOGIN_METHODS
}, 60_000)

afterAll(async () => {
  if (savedCeiling === undefined) delete process.env.LOGIN_METHODS
  else process.env.LOGIN_METHODS = savedCeiling
  await db.release()
  await app.close()
  await pool.end()
}, 60_000)

const noLocal = () => { process.env.LOGIN_METHODS = 'tenant-oidc,platform-oidc,saml' }
const restore = () => { if (savedCeiling === undefined) delete process.env.LOGIN_METHODS; else process.env.LOGIN_METHODS = savedCeiling }

// Same status and body as OIDC and SAML outside the ceiling.
const UNIFORM = { statusCode: 404, error: 'not found' }

describe('with local outside the ceiling, every local entrance returns 404', () => {
  const ENTRANCES: { name: string; hit: () => Promise<{ statusCode: number; body: string }> }[] = [
    { name: 'POST /auth/local/login', hit: () => app.inject({ method: 'POST', url: '/auth/local/login', headers: anon, payload: { identifier: 'a@b.test', password: 'x'.repeat(12) } }) },
    { name: 'POST /auth/local/accept', hit: () => app.inject({ method: 'POST', url: '/auth/local/accept', headers: anon, payload: { token: 'winv_nope', password: 'x'.repeat(12) } }) },
    { name: 'POST /auth/local/reset-request', hit: () => app.inject({ method: 'POST', url: '/auth/local/reset-request', headers: anon, payload: { identifier: 'a@b.test' } }) },
    { name: 'POST /auth/local/reset', hit: () => app.inject({ method: 'POST', url: '/auth/local/reset', headers: anon, payload: { token: 'pwr_nope', password: 'x'.repeat(12) } }) },
    { name: 'POST /auth/local/password', hit: () => app.inject({ method: 'POST', url: '/auth/local/password', headers: H, payload: { currentPassword: 'x', newPassword: 'y'.repeat(12) } }) },
  ]

  it('all five return the same 404 as OIDC and SAML', async () => {
    noLocal()
    try {
      const failures: string[] = []
      for (const e of ENTRANCES) {
        const r = await e.hit()
        if (r.statusCode !== UNIFORM.statusCode || (JSON.parse(r.body) as { error?: string }).error !== UNIFORM.error) {
          failures.push(`${e.name}: ${r.statusCode} ${r.body.slice(0, 80)}`)
        }
      }
      expect(failures, failures.join('\n')).toEqual([])
    } finally {
      restore()
    }
  }, 60_000)

  it('with local back inside the ceiling, the endpoints behave normally again', async () => {
    const r = await app.inject({ method: 'POST', url: '/auth/local/login', headers: anon, payload: { identifier: 'a@b.test', password: 'x'.repeat(12) } })
    expect(r.statusCode, 'a normal refusal, not a 404').toBe(401)
  }, 60_000)
})
