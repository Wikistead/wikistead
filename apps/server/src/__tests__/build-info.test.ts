import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SESSION_COOKIE, createSession } from '../auth/session.js'
import { buildInfo, resolveBuildInfo, UNKNOWN_VERSION } from '../build-info.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { seatMembers, unseatMembers } from './helpers/seat-members.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'

const REPO = resolve(import.meta.dirname, '../../../..')
const ROOT_VERSION = (JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8')) as { version: string }).version
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const STAMP = Date.now().toString(36)
const MEMBER = `buildinfo-member-${STAMP}`

let app: FastifyInstance
let pt: PrivateTenant

beforeAll(async () => {
  pt = await privateTenant(admin, `tbuildinfo${STAMP}`)
  await seatMembers(admin, pt.id, [MEMBER])
  await writeTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await app?.close()
  await deleteTuples(fgaClient, [{ user: `user:${MEMBER}`, relation: 'member', object: `tenant:${pt.id}` }]).catch(() => {})
  await unseatMembers(admin, pt.id, [MEMBER])
  await pt?.dispose()
  await admin.end()
})

describe('one source, in a fixed order', () => {
  const files = (image: unknown, repo: unknown) => (url: URL) =>
    url.pathname.endsWith('/build-info.json') ? (image === undefined ? null : JSON.stringify(image))
      : url.pathname.endsWith('/package.json') ? (repo === undefined ? null : JSON.stringify(repo)) : null

  it('falls back from the image file to the repository to 0.0.0-dev and skips malformed values', () => {
    const repo = { name: 'wikistead', version: '0.2.0' }
    const image = { version: '0.3.1', commit: 'abcdef1234567890' }
    expect(resolveBuildInfo(files(image, repo))).toEqual({ version: '0.3.1', commit: 'abcdef123456' })
    expect(resolveBuildInfo(files(undefined, repo))).toEqual({ version: '0.2.0', commit: null })
    expect(resolveBuildInfo(files(undefined, undefined))).toEqual({ version: UNKNOWN_VERSION, commit: null })
    expect(resolveBuildInfo(files({ version: 'v1', commit: '<script>' }, { name: 'other', version: '1.0.0' }))).toEqual({ version: UNKNOWN_VERSION, commit: null })
  })

  it("in this checkout the version is the repository's package.json version", () => {
    expect(buildInfo().version).toBe(ROOT_VERSION)
  })
})

describe('surfaces', () => {
  it('GET /healthz returns the version without the commit', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz', headers: { host: pt.H.host } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, version: ROOT_VERSION })
  })

  it('GET /admin/version returns the commit to admins only', async () => {
    const asAdmin = await app.inject({ method: 'GET', url: '/admin/version', headers: pt.AUTH })
    expect(asAdmin.statusCode).toBe(200)
    expect(Object.keys(asAdmin.json()).sort()).toEqual(['commit', 'version'])
    expect(asAdmin.json().version).toBe(ROOT_VERSION)

    const cookie = `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId: pt.id, sub: MEMBER, role: 'member' })}`
    const asMember = await app.inject({ method: 'GET', url: '/admin/version', headers: { host: pt.H.host, cookie } })
    expect(asMember.statusCode).toBe(403)
    expect(asMember.body).not.toContain('commit')
    const anon = await app.inject({ method: 'GET', url: '/admin/version', headers: { host: pt.H.host } })
    expect(anon.statusCode).not.toBe(200)
    expect(anon.body).not.toContain('commit')
  })
})
