// A host that names no workspace (a typo, a removed address, or `accounts.<domain>`) gets the code
// workspace_not_found, so the app can say so and, where accounts exist, link to the user's workspaces.
// Tested through buildApp.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../app.js'

const ENV_KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_SUBJECT_NAMESPACE'] as const
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const HOST = `nosuchworkspace${Date.now().toString(36)}.localhost`

let app: FastifyInstance
beforeAll(async () => {
  for (const k of ENV_KEYS) delete process.env[k]
  app = await buildApp()
  await app.ready()
}, 60_000)
afterEach(() => { for (const k of ENV_KEYS) delete process.env[k] })
afterAll(async () => {
  await app?.close()
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
})

describe('a host that names no workspace', () => {
  it('returns workspace_not_found (404) instead of a generic not_found', async () => {
    for (const url of ['/auth/me', '/auth/login-options', '/branding']) {
      const r = await app.inject({ method: 'GET', url, headers: { host: HOST } })
      expect(r.statusCode, url).toBe(404)
      expect(r.json(), url).toMatchObject({ code: 'workspace_not_found', status: 404, error: 'tenant not found', accountHomeUrl: null })
    }
  })

  it('includes only the account workspaces URL when accounts exist', async () => {
    process.env.PLATFORM_OIDC_ISSUER = 'https://app.example.test/oidc'
    process.env.PLATFORM_OIDC_SUBJECT_NAMESPACE = 'wacct_'
    const r = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: HOST } })
    expect(r.statusCode).toBe(404)
    expect(r.json().accountHomeUrl).toBe('https://app.example.test/accounts/continue')
    expect(Object.keys(r.json()).sort()).toEqual(['accountHomeUrl', 'code', 'detail', 'error', 'status', 'title', 'type'])
  })

  it('still serves an existing workspace', async () => {
    const r = await app.inject({ method: 'GET', url: '/auth/login-options', headers: { host: 'dev.localhost' } })
    expect(r.statusCode).toBe(200)
  })
})
