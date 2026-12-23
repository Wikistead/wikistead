// The normal import boundary applies to extension importers too.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { buildImportArchive, parseImportResult } from '@wikistead/extensions'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
import { ensureMembers, memberTuples } from './helpers/membership.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const VIEWER = 'ext-import-viewer'
let app: FastifyInstance
let T: PrivateTenant
let SPACE: string
let viewerH: Record<string, string>

function archive(title: string): string {
  const v = parseImportResult({
    pages: [
      { path: 'Bear', title, markdown: `# ${title}\n\nfrom an importer` },
      { path: 'Bear/Child', title: `${title} child`, markdown: 'child', attachments: [{ name: 'a.txt', base64: Buffer.from('hi').toString('base64') }] },
    ],
  }, { maxBytes: 1_000_000 })
  if (!v.ok) throw new Error(v.reason)
  return Buffer.from(buildImportArchive(v.pages)).toString('base64')
}
const importInto = (space: string, headers: Record<string, string>, title: string) =>
  app.inject({ method: 'POST', url: `/spaces/${space}/import`, headers, payload: JSON.stringify({ zipBase64: archive(title), publish: true }) })
const titlesIn = async (tenant: string, space: string) =>
  (await admin<{ title: string }[]>`SELECT title FROM pages WHERE tenant_id = ${tenant} AND space_id = ${space} ORDER BY title`).map((r) => r.title)

beforeAll(async () => {
  T = await privateTenant(admin, 'textimport')
  const [space] = await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${T.id}, 'Imports') RETURNING id`
  SPACE = space!.id
  await writeTuples(fgaClient, [{ user: `tenant:${T.id}`, relation: 'tenant', object: `space:${SPACE}` }])
  await ensureMembers(T.id, [VIEWER])
  await writeTuples(fgaClient, [{ user: `user:${VIEWER}`, relation: 'viewer_member', object: `space:${SPACE}` }])
  const sid = await createSession(valkey, { tenantId: T.id, sub: VIEWER })
  viewerH = { host: T.AUTH.host, cookie: `${SESSION_COOKIE}=${sid}`, 'content-type': 'application/json' }
  app = await buildApp(); await app.ready()
}, 120_000)

afterAll(async () => {
  await app?.close()
  await deleteTuples(fgaClient, [
    { user: `tenant:${T.id}`, relation: 'tenant', object: `space:${SPACE}` },
    { user: `user:${VIEWER}`, relation: 'viewer_member', object: `space:${SPACE}` },
    ...memberTuples(T.id, [VIEWER]),
  ]).catch(() => {})
  await T.dispose(); await valkey.quit(); await admin.end(); await pool.end()
}, 60_000)

describe('an extension importer\'s archive uses the normal import permissions', () => {
  it('an editor\'s import lands in the chosen space, titled from the importer\'s pages', async () => {
    const r = await importInto(SPACE, T.H, 'Editor import')
    expect(r.statusCode, r.body).toBe(200)
    expect(await titlesIn(T.id, SPACE)).toEqual(expect.arrayContaining(['Editor import', 'Editor import child']))
  })

  it('a viewer is refused and nothing is written', async () => {
    const before = await titlesIn(T.id, SPACE)
    const r = await importInto(SPACE, viewerH, 'Viewer import')
    expect(r.statusCode).toBe(403)
    expect(await titlesIn(T.id, SPACE)).toEqual(before)
  })

  it('another workspace\'s space is never written', async () => {
    const before = await titlesIn('tenant_acme', 'acme_space')
    const r = await importInto('acme_space', T.H, 'Cross import')
    expect([403, 404]).toContain(r.statusCode)
    expect(await titlesIn('tenant_acme', 'acme_space')).toEqual(before)
  })
})
