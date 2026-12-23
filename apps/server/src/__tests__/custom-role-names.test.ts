import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const H = { host: 'dev.localhost', authorization: 'Bearer dev-token' }
const STAMP = Date.now().toString(36)
const N = (s: string) => `crn-${STAMP}-${s}`

let app: FastifyInstance
let tenant: Tenant

beforeAll(async () => {
  tenant = (await new TenantRegistry(pool).findBySlug('dev'))!
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await admin`DELETE FROM roles WHERE tenant_id = ${tenant.id} AND lower(name) LIKE ${`crn-${STAMP}-%`}`
  await app?.close()
  await pool.end()
  await admin.end()
}, 60_000)

const create = (name: string, capabilities: string[] = ['view'], scope = 'resource') =>
  app.inject({ method: 'POST', url: '/admin/roles', headers: H, payload: { name, capabilities, scope } })

describe('custom role names', () => {
  it('a name that differs only by letter case is taken (create)', async () => {
    expect((await create(N('Reviewer'))).statusCode).toBe(201)
    const dup = await create(N('reviewer'))
    expect(dup.statusCode).toBe(409)
    expect(dup.json().code).toBe('role_name_taken')
  })

  it("a rename into another role's name, in any case, is taken", async () => {
    const a = (await create(N('alpha'))).json().id as string
    expect((await create(N('beta'))).statusCode).toBe(201)
    const put = await app.inject({ method: 'PUT', url: `/admin/roles/${a}`, headers: H, payload: { name: N('BETA'), capabilities: ['view'] } })
    expect(put.statusCode).toBe(409)
    expect(put.json().code).toBe('role_name_taken')
    // a case-only rename of itself is not a collision
    const self = await app.inject({ method: 'PUT', url: `/admin/roles/${a}`, headers: H, payload: { name: N('Alpha'), capabilities: ['view'] } })
    expect(self.statusCode, self.body).toBe(200)
  })

  it('two rows that already differ only by case stay editable under their own names', async () => {
    const id = (await create(N('legacy-a'))).json().id as string
    // Rows like this can predate the case-insensitive rule.
    await admin`INSERT INTO roles (id, tenant_id, name, capabilities, scope) VALUES (${`crn-${STAMP}-row`}, ${tenant.id}, ${N('LEGACY-A')}, ${['view']}, 'resource')`
    const put = await app.inject({ method: 'PUT', url: `/admin/roles/${id}`, headers: H, payload: { name: N('legacy-a'), capabilities: ['view', 'comment'] } })
    expect(put.statusCode, put.body).toBe(200)
  })

  it('`member` is reserved, in any case, at both scopes', async () => {
    const cases: [string, string, string[]][] = [['member', 'tenant', ['createSpaces']], ['Member', 'resource', ['view']]]
    for (const [name, scope, caps] of cases) {
      const r = await create(name, caps, scope)
      expect(r.statusCode, `${name} @ ${scope}`).toBe(400)
      expect(r.json().code).toBe('role_name_reserved')
    }
  })

  it('reserves built-in names in every locale and case while capability nouns stay free', async () => {
    const cases: [string, string, string[]][] = [
      // Space and page built-ins, in every locale
      ['閲覧のみ', 'resource', ['view']], ['コメント可', 'resource', ['comment']], ['Kann ansehen', 'resource', ['view']], ['kann ansehen', 'resource', ['view']],
      ['フルアクセス', 'resource', ['view']], ['Full access', 'resource', ['view']],
      ['メンバー', 'tenant', ['createSpaces']], ['관리자', 'tenant', ['createSpaces']],
      ['commenter', 'resource', ['comment']], ['Can comment', 'resource', ['comment']], ['kann kommentieren', 'resource', ['comment']],
    ]
    for (const [name, scope, caps] of cases) {
      const r = await create(name, caps, scope)
      expect(r.statusCode, name).toBe(400)
      expect(r.json().code, name).toBe('role_name_reserved')
    }
    // `deleter` is only a capability noun in both English and German
    await admin`DELETE FROM roles WHERE tenant_id = ${tenant.id} AND name = 'Löschverwalter'`
    const free = await create('Löschverwalter')
    expect(free.statusCode, free.body).toBe(201)
    await admin`DELETE FROM roles WHERE id = ${free.json().id as string}`
  })

  it('two concurrent creates of one name answer 201 and 409, never 500', async () => {
    const name = N('race')
    const results = await Promise.all([create(name), create(name), create(name)])
    const codes = results.map((r) => r.statusCode).sort()
    expect(codes).toEqual([201, 409, 409])
  })
})
