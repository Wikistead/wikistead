// A space the caller cannot see (another tenant's included) is a 404. One they can view but not edit is 403.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalStorageDriver } from '../storage/index.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const MISSING = '00000000-0000-4000-8000-000000001828'

let app: FastifyInstance
let A: PrivateTenant
let B: PrivateTenant
let SPACE_A: string
let SPACE_B: string // in tenant B, where dev-user is an admin too
let SPACE_HIDDEN: string // in tenant A, but dev-user holds nothing on it (no tenant edge, no grant)

const zip = zipSync({ 'note.md': strToU8('# Note\n\nBody.\n') })
const routes = (spaceId: string, H: Record<string, string>) => ({
  sync: () => app.inject({ method: 'POST', url: `/spaces/${spaceId}/import`, headers: H, payload: { zipBase64: Buffer.from(zip).toString('base64') } }),
  issue: () => app.inject({ method: 'POST', url: `/spaces/${spaceId}/imports/uploads`, headers: H, payload: { sizeBytes: zip.byteLength } }),
  confirm: () => app.inject({ method: 'POST', url: `/spaces/${spaceId}/imports/${MISSING}/confirm`, headers: H, payload: {} }),
  status: () => app.inject({ method: 'GET', url: `/spaces/${spaceId}/imports/${MISSING}`, headers: H }),
})
const counts = async () => {
  const [r] = await admin<{ imports: number; pages: number }[]>`
    SELECT (SELECT count(*)::int FROM imports WHERE tenant_id IN (${A.id}, ${B.id})) AS imports,
           (SELECT count(*)::int FROM pages WHERE tenant_id IN (${A.id}, ${B.id})) AS pages`
  return r!
}
const clearLimit = async () => {
  for (const t of [A, B]) {
    const keys = await app.valkey.keys(`rl:impup:${t.id}:*`)
    if (keys.length) await app.valkey.del(...keys)
  }
}

beforeAll(async () => {
  A = await privateTenant(admin, 'timpnfa')
  B = await privateTenant(admin, 'timpnfb')
  const mk = async (tenantId: string, name: string) => (await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${tenantId}, ${name}) RETURNING id`)[0]!.id
  SPACE_A = await mk(A.id, 'Import target')
  SPACE_B = await mk(B.id, 'Another tenant')
  SPACE_HIDDEN = await mk(A.id, 'Not shared with the caller')
  await writeTuples(fgaClient, [
    { user: `tenant:${A.id}`, relation: 'tenant', object: `space:${SPACE_A}` },
    { user: `tenant:${B.id}`, relation: 'tenant', object: `space:${SPACE_B}` },
  ])
  app = await buildApp(); await app.ready()
  await new LogicalStorageDriver().ensureBucket()
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `tenant:${A.id}`, relation: 'tenant', object: `space:${SPACE_A}` },
    { user: `tenant:${B.id}`, relation: 'tenant', object: `space:${SPACE_B}` },
  ]).catch(() => {})
  await clearLimit()
  await app.close()
  await A.dispose(); await B.dispose()
  await pool.end(); await admin.end()
}, 300_000)

describe('a space the caller cannot see is a 404 on every import route', () => {
  for (const [label, space, host] of [
    ['a space that does not exist', () => MISSING, () => A.H],
    ['a space of this tenant the caller cannot see', () => SPACE_HIDDEN, () => A.H],
    ['another tenant\'s space (no standing there)', () => SPACE_B, () => A.H],
    ['another tenant\'s space, asked by an admin of both tenants through this tenant\'s address', () => SPACE_B, () => A.H],
  ] as const) {
    it(`${label} → 404 on all four routes, and nothing is created`, async () => {
      // The second case removes dev-user's membership of tenant B; the third keeps it.
      const strip = label.includes('no standing')
      const bTuples = [{ user: `user:${USER}`, relation: 'admin', object: `tenant:${B.id}` }, { user: `user:${USER}`, relation: 'member', object: `tenant:${B.id}` }]
      if (strip) await deleteTuples(fgaClient, bTuples)
      try {
        await clearLimit()
        const before = await counts()
        const r = routes(space(), host())
        for (const [name, call] of Object.entries(r)) {
          const res = await call()
          expect(res.statusCode, `${name}: ${res.body}`).toBe(404)
          expect((res.json() as { code?: string }).code, `${name} carries the plain not-found code`).toBe('not_found')
        }
        expect(await counts(), 'no import row or page in either tenant').toEqual(before)
      } finally {
        if (strip) await writeTuples(fgaClient, bTuples)
      }
    }, 120_000)
  }
})

describe('a space the caller sees but may not edit stays a 403', () => {
  it('a viewer of this tenant\'s space is told 403', async () => {
    const own = [
      { user: `user:${USER}`, relation: 'admin', object: `tenant:${A.id}` },
    ]
    const viewer = { user: `user:${USER}`, relation: 'viewer_member', object: `space:${SPACE_A}` }
    await deleteTuples(fgaClient, own)
    await writeTuples(fgaClient, [viewer])
    try {
      await clearLimit()
      const before = await counts()
      for (const [name, call] of Object.entries(routes(SPACE_A, A.H))) {
        const res = await call()
        expect(res.statusCode, `${name}: ${res.body}`).toBe(403)
      }
      expect(await counts(), 'nothing is created').toEqual(before)
    } finally {
      await deleteTuples(fgaClient, [viewer]).catch(() => {})
      await writeTuples(fgaClient, own)
    }
  }, 120_000)

  it('and the editor is let through', async () => {
    await clearLimit()
    const res = await routes(SPACE_A, A.H).issue()
    expect(res.statusCode, res.body).toBe(201)
  }, 120_000)
})
