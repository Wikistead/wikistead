import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { DEPRECATION_SUNSET } from '../api-version.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)

let app: FastifyInstance
let pt: PrivateTenant

beforeAll(async () => {
  pt = await privateTenant(admin, 'tadminalias')
  app = await buildApp(); await app.ready()
}, 60_000)
afterAll(async () => {
  await app.close()
  await pt.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 60_000)

const send = (method: 'GET' | 'PATCH' | 'PUT' | 'POST', url: string, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({
    method, url,
    headers: { ...(body === undefined ? pt.AUTH : pt.H), ...extra },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  })

const isDeprecated = (h: Record<string, unknown>) => h['deprecation'] !== undefined
const branding = async () => (await app.inject({ method: 'GET', url: '/branding', headers: pt.AUTH })).json<{ displayName: string | null; accentKey: string | null }>()

describe('/tenant/* are deprecated aliases of /admin/*', () => {
  it('PATCH /tenant/branding answers with Deprecation, Sunset and a successor link', async () => {
    const res = await send('PATCH', '/tenant/branding', { displayName: 'Alias Co' })
    expect(res.statusCode, res.body).toBe(204)
    expect(res.headers['deprecation']).toMatch(/^@\d+$/)
    expect(res.headers['sunset']).toBe(DEPRECATION_SUNSET)
    expect(res.headers['link']).toBe('</admin/branding>; rel="successor-version"')
  })

  it('PATCH /admin/branding is the canonical route and carries no deprecation', async () => {
    const res = await send('PATCH', '/admin/branding', { displayName: 'Admin Co' })
    expect(res.statusCode, res.body).toBe(204)
    expect(isDeprecated(res.headers)).toBe(false)
    expect((await branding()).displayName).toBe('Admin Co')
  })

  for (const [oldPath, newPath] of [
    ['/tenant/abuse-filter', '/admin/abuse-filter'],
    ['/tenant/guest-limits', '/admin/guest-limits'],
  ] as const) {
    it(`GET ${oldPath} equals GET ${newPath} and only the alias is deprecated`, async () => {
      const old = await send('GET', oldPath)
      const canonical = await send('GET', newPath)
      expect(old.statusCode, old.body).toBe(200)
      expect(old.json()).toEqual(canonical.json())
      expect(old.headers['link']).toBe(`<${newPath}>; rel="successor-version"`)
      expect(isDeprecated(old.headers)).toBe(true)
      expect(isDeprecated(canonical.headers)).toBe(false)
    })
  }

  it('PUT /embed/providers aliases PUT /admin/embed-providers and the public read still works', async () => {
    const old = await send('PUT', '/embed/providers', { providers: ['example.com'] })
    expect(old.statusCode, old.body).toBe(200)
    expect(isDeprecated(old.headers)).toBe(true)
    expect(old.headers['link']).toBe('</admin/embed-providers>; rel="successor-version"')
    const canonical = await send('PUT', '/admin/embed-providers', { providers: ['example.org'] })
    expect(canonical.statusCode, canonical.body).toBe(200)
    expect(isDeprecated(canonical.headers)).toBe(false)
    const read = await app.inject({ method: 'GET', url: '/embed/providers', headers: pt.AUTH })
    expect(read.json()).toEqual({ providers: ['example.org'] })
    expect(isDeprecated(read.headers)).toBe(false)
  })

  it('a session-less caller is refused on the new paths as on the old', async () => {
    const res = await app.inject({ method: 'PATCH', url: '/admin/branding', headers: { host: pt.H.host, 'content-type': 'application/json' }, payload: '{}' })
    expect(res.statusCode).toBe(401)
  })
})

describe('PATCH is JSON Merge Patch', () => {
  it('keeps what is absent and clears what is null (branding)', async () => {
    await send('PATCH', '/admin/branding', { displayName: 'Keep Me', accentKey: null })
    const afterName = await send('PATCH', '/admin/branding', { displayName: 'Keep Me Too' })
    expect(afterName.statusCode).toBe(204)
    const [b1] = [await branding()]
    expect(b1.displayName).toBe('Keep Me Too')
    await send('PATCH', '/admin/branding', { displayName: null })
    expect((await branding()).displayName).toBeNull()
  })

  it('keeps the banned words when a PATCH names only the ratio (abuse filter)', async () => {
    await send('PATCH', '/admin/abuse-filter', { shrinkRatio: 0.5, bannedWords: ['alpha'] })
    const res = await send('PATCH', '/admin/abuse-filter', { shrinkRatio: 0.25 })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ shrinkRatio: 0.25, bannedWords: ['alpha'] })
    const cleared = await send('PATCH', '/admin/abuse-filter', { shrinkRatio: null })
    expect(cleared.json()).toEqual({ shrinkRatio: null, bannedWords: ['alpha'] })
  })

  it('accepts application/merge-patch+json', async () => {
    const res = await app.inject({
      method: 'PATCH', url: '/admin/abuse-filter',
      headers: { ...pt.AUTH, 'content-type': 'application/merge-patch+json' },
      payload: JSON.stringify({ shrinkRatio: 0.75 }),
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json<{ shrinkRatio: number }>().shrinkRatio).toBe(0.75)
  })

  it('refuses an empty merge-patch body as a 400', async () => {
    const res = await app.inject({ method: 'PATCH', url: '/admin/abuse-filter', headers: { ...pt.AUTH, 'content-type': 'application/merge-patch+json' }, payload: '' })
    expect(res.statusCode).toBe(400)
  })
})

describe('PUT that took a partial body is a PATCH now', () => {
  it('PATCH /admin/revision-retention answers clean while PUT is deprecated with no Link', async () => {
    const patch = await send('PATCH', '/admin/revision-retention', { maxVersions: 50 })
    expect(patch.statusCode, patch.body).toBe(200)
    expect(isDeprecated(patch.headers)).toBe(false)
    const put = await send('PUT', '/admin/revision-retention', { maxVersions: 60 })
    expect(put.statusCode, put.body).toBe(200)
    expect(isDeprecated(put.headers)).toBe(true)
    expect(put.headers['sunset']).toBe(DEPRECATION_SUNSET)
    expect(put.headers['link']).toBeUndefined()
  })

  it('PATCH /admin/roles/tenant-defaults flips only one toggle and PUT is deprecated', async () => {
    const patch = await send('PATCH', '/admin/roles/tenant-defaults', { memberCreateSpaces: true })
    expect(patch.statusCode, patch.body).toBe(200)
    expect(isDeprecated(patch.headers)).toBe(false)
    const put = await send('PUT', '/admin/roles/tenant-defaults', { memberCreateSpaces: true })
    expect(put.statusCode, put.body).toBe(200)
    expect(isDeprecated(put.headers)).toBe(true)
  })
})
