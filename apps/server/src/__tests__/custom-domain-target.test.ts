// The CNAME target for a custom domain: registered through custom-domain-target-sink.ts (null by default) and
// returned by the admin custom-domain list.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { customDomainTarget, registerCustomDomainTarget, resetCustomDomainTarget } from '../custom-domain-target-sink.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

describe('the sink', () => {
  afterEach(() => resetCustomDomainTarget())

  it('names no target until something registers one (the default)', () => {
    expect(customDomainTarget()).toBeNull()
  })

  it('returns the registered hostname, lower-cased and trimmed', () => {
    registerCustomDomainTarget(() => '  Origin.Example.NET ')
    expect(customDomainTarget()).toBe('origin.example.net')
  })

  it('answers null for anything a person could not paste into a DNS panel as a hostname', () => {
    for (const bad of ['https://origin.example.net', 'origin.example.net/path', 'origin example.net', 'localhost', '', '   ', '203.0.113.7', '-a.example.net']) {
      registerCustomDomainTarget(() => bad)
      expect(customDomainTarget(), JSON.stringify(bad)).toBeNull()
    }
  })

  it('a source that returns null or throws names no target, and does not throw', () => {
    registerCustomDomainTarget(() => null)
    expect(customDomainTarget()).toBeNull()
    registerCustomDomainTarget(() => { throw new Error('boom') })
    expect(customDomainTarget()).toBeNull()
  })
})

describe('GET /admin/custom-domains carries the target next to the rows', () => {
  const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
  let pt: PrivateTenant
  let app: FastifyInstance

  beforeAll(async () => {
    pt = await privateTenant(adminPool, 'tcdtarget')
    app = await buildApp()
    await app.ready()
  }, 180_000)
  afterAll(async () => {
    resetCustomDomainTarget()
    await app?.close()
    await pt.dispose()
    await adminPool.end()
    await pool.end()
  }, 60_000)
  afterEach(() => resetCustomDomainTarget())

  const list = async () => {
    const res = await app.inject({ method: 'GET', url: '/admin/custom-domains', headers: pt.AUTH })
    expect(res.statusCode).toBe(200)
    return res.json() as { domains: unknown[]; nextCursor: string | null; fallbackOrigin: string | null }
  }

  it('is null on a build that registers nothing (self-host): and the rows are still there', async () => {
    const body = await list()
    expect(body.fallbackOrigin).toBeNull()
    expect(body.domains).toEqual([])
    expect(body.nextCursor).toBeNull()
  })

  it('carries the registered hostname', async () => {
    registerCustomDomainTarget(() => 'origin.example.net')
    expect((await list()).fallbackOrigin).toBe('origin.example.net')
  })

  it('stays admin-only, so a caller with no session gets 401, not the target', async () => {
    registerCustomDomainTarget(() => 'origin.example.net')
    const res = await app.inject({ method: 'GET', url: '/admin/custom-domains', headers: { host: pt.AUTH.host } })
    expect(res.statusCode).toBe(401)
    expect(res.body).not.toContain('origin.example.net')
  })
})
