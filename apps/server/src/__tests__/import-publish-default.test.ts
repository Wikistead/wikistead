// The publish default is decided in the route, so it is checked through the route.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { resolveImportPublish, IMPORT_PUBLISHES_BY_DEFAULT } from '../import/index.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'

let app: FastifyInstance
let TENANT: string
let SPACE: string
let dispose: () => Promise<void>
let H: { host: string; authorization: string; 'content-type': string }

const ARCHIVE = () => zipSync({
  'Runbook.md': strToU8('# Runbook\n\nRestart the server, then check the logs.\n'),
  'Onboarding.md': strToU8('# Onboarding\n\nWelcome aboard.\n'),
})

const importArchiveVia = (body: Record<string, unknown>) =>
  app.inject({
    method: 'POST', url: `/spaces/${SPACE}/import`, headers: H,
    payload: JSON.stringify({ zipBase64: Buffer.from(ARCHIVE()).toString('base64'), ...body }),
  })

/** Published snapshots, which readers and export see. */
async function publishedBodies(): Promise<(string | null)[]> {
  const rows = await admin<{ published_md: string | null }[]>`
    SELECT published_md FROM pages WHERE tenant_id = ${TENANT} AND space_id = ${SPACE} ORDER BY title`
  return rows.map((r) => r.published_md)
}

async function clearPages(): Promise<void> {
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT} AND space_id = ${SPACE}`
}

beforeAll(async () => {
  const t = await privateTenant(admin, 'imppub')
  TENANT = t.id
  dispose = t.dispose
  const [space] = await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Publish default') RETURNING id`
  SPACE = space!.id
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  ])
  app = await buildApp()
  await app.ready()
  H = { host: `${t.slug}.localhost`, authorization: 'Bearer dev-token', 'content-type': 'application/json' }
}, 180_000)

afterAll(async () => {
  await app?.close()
  await deleteTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  ]).catch(() => {})
  await dispose?.()
  await admin.end()
  await pool.end()
})

describe('imported pages are visible by default', () => {
  it('with no choice made, imported pages are published', async () => {
    await clearPages()
    const res = await importArchiveVia({})
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().pagesCreated).toBe(2)
    // Without publishing, both bodies would be null.
    const bodies = await publishedBodies()
    expect(bodies).toHaveLength(2)
    expect(bodies.every((b) => b != null && b.trim() !== ''),
      `every imported page has a published snapshot :: ${JSON.stringify(bodies)}`).toBe(true)
    expect(bodies.join('\n'), 'the content is there').toContain('Restart the server')
  }, 300_000)

  it('turning publishing off leaves drafts', async () => {
    await clearPages()
    const res = await importArchiveVia({ publish: false })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().pagesCreated).toBe(2)
    expect(res.json().published, 'nothing published when it was declined').toBe(0)
    const bodies = await publishedBodies()
    expect(bodies.every((b) => b == null), `no published snapshot :: ${JSON.stringify(bodies)}`).toBe(true)
  }, 300_000)

  it('sync and queued imports resolve the publish flag with one function', () => {
    // The queued path stores the flag and reads it back later, so it must apply the same default.
    expect(resolveImportPublish(undefined), 'no choice means the default').toBe(IMPORT_PUBLISHES_BY_DEFAULT)
    expect(resolveImportPublish(false), 'an explicit no is honoured').toBe(false)
    expect(resolveImportPublish(true)).toBe(true)
    expect(IMPORT_PUBLISHES_BY_DEFAULT, 'publishing is the default').toBe(true)
  })
})
