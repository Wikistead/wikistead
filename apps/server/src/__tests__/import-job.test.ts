// The worker timer does not run under inject, so tests drain the queue directly.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { IMPORT_SYNC_MAX_NODES, drainImportJobsInScope, readImportStatus } from '../import/jobs.js'
import { privateTenant } from './helpers/private-tenant.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const STRANGER = 'timpjob-stranger'

let app: FastifyInstance
let TENANT: string
let SPACE: string
let OTHER_SPACE: string
let dispose: () => Promise<void>
let H: { host: string; authorization: string; 'content-type': string }

// Tiny notes, so only the node count crosses the threshold.
function vaultOf(n: number, prefix: string): Uint8Array {
  const files: Record<string, Uint8Array> = {}
  for (let i = 0; i < n; i++) files[`${prefix} ${String(i).padStart(4, '0')}.md`] = strToU8(`# ${prefix} ${i}\n\nBody ${i}.\n`)
  // A file the importer cannot represent, so the report has something to name.
  files[`${prefix} board.canvas`] = strToU8('{"nodes":[],"edges":[]}')
  return zipSync(files)
}

const post = (spaceId: string, zip: Uint8Array) =>
  app.inject({
    method: 'POST', url: `/spaces/${spaceId}/import`, headers: H,
    payload: { zipBase64: Buffer.from(zip).toString('base64') },
  })

const drain = () => drainImportJobsInScope({ fga: fgaClient, storage: new LogicalStorageDriver(), driver: new LogicalSearchDriver() })

beforeAll(async () => {
  const t = await privateTenant(admin, 'timpjob')
  TENANT = t.id
  dispose = t.dispose
  H = t.H
  app = await buildApp(); await app.ready()
  const [space] = await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Job target') RETURNING id`
  SPACE = space!.id
  const [other] = await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Somewhere else') RETURNING id`
  OTHER_SPACE = other!.id
  // The slug is fixed, so clear rows left by an aborted run.
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${OTHER_SPACE}` },
  ])
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${OTHER_SPACE}` },
  ]).catch(() => {})
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`.catch(() => {})
  await app.close()
  await dispose?.()
  await pool.end(); await admin.end()
}, 300_000)

describe('the size threshold selects sync or background import', () => {
  it('stays synchronous below the threshold', async () => {
    const res = await post(SPACE, vaultOf(3, 'small'))
    expect(res.statusCode, 'small vault answers with its report').toBe(200)
    const report = res.json()
    expect(report.pagesCreated).toBe(3)
    const [{ count }] = await admin<{ count: string }[]>`SELECT count(*)::text FROM imports WHERE tenant_id = ${TENANT}`
    expect(count, 'nothing queued').toBe('0')
  }, 300_000)

  it('answers 202 above the threshold, creates pages on drain and stores the report on the row', async () => {
    const before = await admin<{ count: string }[]>`SELECT count(*)::text AS count FROM pages WHERE tenant_id = ${TENANT}`
    const n = IMPORT_SYNC_MAX_NODES + 1
    const res = await post(SPACE, vaultOf(n, 'big'))
    expect(res.statusCode, 'too big for one request').toBe(202)
    const { importId, nodesTotal } = res.json()
    expect(nodesTotal, 'node count matches the archive').toBe(n)

    const mid = await admin<{ count: string }[]>`SELECT count(*)::text AS count FROM pages WHERE tenant_id = ${TENANT}`
    expect(mid[0]!.count, 'request created no pages').toBe(before[0]!.count)
    const queued = await readImportStatus({ id: importId, tenantId: TENANT, spaceId: SPACE, readerSub: null })
    expect(queued?.status).toBe('queued')

    expect(await drain(), 'drain picked the job up').toBe(1)

    const done = await readImportStatus({ id: importId, tenantId: TENANT, spaceId: SPACE, readerSub: null })
    expect(done?.status, 'job completed').toBe('done')
    expect(done?.report?.pagesCreated, 'all pages created').toBe(n)
    expect(done?.nodesDone).toBe(n)
    const after = await admin<{ count: string }[]>`SELECT count(*)::text AS count FROM pages WHERE tenant_id = ${TENANT}`
    expect(Number(after[0]!.count) - Number(before[0]!.count), 'pages exist').toBe(n)

    // Readable from a different request than the one that started the import.
    const status = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/imports/${importId}`, headers: H })
    expect(status.statusCode).toBe(200)
    expect(status.json().report.pagesCreated, 'report persisted').toBe(n)
    // The pool returns JSONB as a string, so it must be parsed.
    const degraded = status.json().report.degraded
    expect(Array.isArray(degraded), 'report is structured').toBe(true)
    expect(degraded.map((d: { what: string }) => d.what).join(' '), 'the canvas is named')
      .toMatch(/canvas/i)

    // Queued imports publish by default, like synchronous ones.
    const [{ published }] = await admin<{ published: string }[]>`
      SELECT count(*)::text AS published FROM pages WHERE tenant_id = ${TENANT} AND published_at IS NOT NULL`
    expect(Number(published), 'job import publishes').toBeGreaterThan(0)
  }, 600_000)

  it('409s a second import for a space while one is pending and frees the slot once it settles', async () => {
    const first = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'race-a'))
    expect(first.statusCode).toBe(202)
    const second = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'race-b'))
    expect(second.statusCode, 'second import is refused').toBe(409)
    // The 409 names the running import with an id the status route accepts.
    const busy = second.json() as { running?: { id: string; status: string; nodesTotal: number } }
    expect(busy.running?.id, '409 names the running import').toBe(first.json().importId)
    expect(busy.running?.status, 'its status').toMatch(/queued|running/)
    expect(busy.running?.nodesTotal, 'its size').toBeGreaterThan(0)
    const followed = await app.inject({
      method: 'GET', url: `/spaces/${SPACE}/imports/${busy.running!.id}`, headers: H,
    })
    expect(followed.statusCode, 'the returned id is readable').toBe(200)
    const elsewhere = await post(OTHER_SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'race-c'))
    expect(elsewhere.statusCode, 'the limit is per space').toBe(202)

    await drain(); await drain()
    const third = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'race-d'))
    expect(third.statusCode, 'finished import releases the slot').toBe(202)
    await drain()
  }, 600_000)

  it('requires space edit before queuing an archive', async () => {
    const [space] = await admin<{ id: string }[]>`
      INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, 'Not yours') RETURNING id`
    const forbidden = space!.id
    // The job path returns before createPage, so the route itself must check access.
    const res = await post(forbidden, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'nope'))
    expect(res.statusCode, 'invisible space is 404').toBe(404)
    const [{ count }] = await admin<{ count: string }[]>`
      SELECT count(*)::text FROM imports WHERE tenant_id = ${TENANT} AND space_id = ${forbidden}`
    expect(count, 'nothing queued or staged').toBe('0')
    await admin`DELETE FROM spaces WHERE id = ${forbidden}`
  }, 300_000)

  it('status is scoped to the space and tenant and returns 404 otherwise', async () => {
    const res = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'scoped'))
    expect(res.statusCode).toBe(202)
    const { importId } = res.json()

    // `imports` has no RLS, so the query must filter by tenant and space itself.
    const crossSpace = await app.inject({ method: 'GET', url: `/spaces/${OTHER_SPACE}/imports/${importId}`, headers: H })
    expect(crossSpace.statusCode, 'another space is 404').toBe(404)
    expect(await readImportStatus({ id: importId, tenantId: TENANT, spaceId: OTHER_SPACE, readerSub: null }), 'readImportStatus agrees').toBeNull()
    expect(await readImportStatus({ id: importId, tenantId: 'tenant_dev', spaceId: SPACE, readerSub: null }), 'another tenant sees nothing').toBeNull()

    await writeTuples(fgaClient, [{ user: `user:${STRANGER}`, relation: 'member', object: `tenant:${TENANT}` }])
    try {
      const { assertCanQueueImport } = await import('../import/jobs.js')
      const { acquireTenantDb } = await import('../db/index.js')
      const db = await acquireTenantDb({ id: TENANT, slug: 'timpjob', plan: 'business', isolation: 'logical' } as Parameters<typeof acquireTenantDb>[0])
      try {
        // 403 if the stranger can see the space, 404 if not.
        await expect(assertCanQueueImport(fgaClient, db, STRANGER, SPACE), 'non-editor is refused')
          .rejects.toMatchObject({ statusCode: expect.toSatisfy((c: number) => c === 403 || c === 404) })
      } finally {
        await db.release()
      }
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${STRANGER}`, relation: 'member', object: `tenant:${TENANT}` }]).catch(() => {})
    }
    await drain()
  }, 600_000)

  it('another editor sees import progress but not its report or failure text', async () => {
    // The report names archive files and the importer's drafts, so other editors get only status
    // and progress.
    const OTHER_EDITOR = 'timpjob-other-editor'
    const otherTuples = [
      { user: `user:${OTHER_EDITOR}`, relation: 'member', object: `tenant:${TENANT}` },
      { user: `user:${OTHER_EDITOR}`, relation: 'editor_member', object: `space:${SPACE}` },
    ]
    await admin`INSERT INTO members (tenant_id, sub, email, display_name, role) VALUES (${TENANT}, ${OTHER_EDITOR}, ${`${OTHER_EDITOR}@t.test`}, ${OTHER_EDITOR}, 'member') ON CONFLICT DO NOTHING`
    await writeTuples(fgaClient, otherTuples)
    try {
      const res = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'mine'))
      expect(res.statusCode).toBe(202)
      const { importId } = res.json()
      await drain()
      // Simulate a draft skipped at publish. The column may hold an encoded string.
      await admin`UPDATE imports SET report = jsonb_set(
        CASE WHEN jsonb_typeof(report) = 'string' THEN (report #>> '{}')::jsonb ELSE report END,
        '{publishSkipped}', '[{"title":"Importer Secret Draft","reason":"quota"}]'::jsonb) WHERE id = ${importId}`

      const own = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/imports/${importId}`, headers: H })
      expect(own.statusCode).toBe(200)
      expect(own.json().report.publishSkipped[0].title, 'the importer reads their own report').toBe('Importer Secret Draft')
      expect(own.body, 'including the unrepresented file').toMatch(/canvas/i)

      const other = await app.inject({
        method: 'GET', url: `/spaces/${SPACE}/imports/${importId}`,
        headers: { host: H.host, cookie: `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId: TENANT, sub: OTHER_EDITOR })}` },
      })
      expect(other.statusCode, 'another editor may follow the import').toBe(200)
      expect(other.json().status).toBe('done')
      expect(other.json().nodesDone).toBe(IMPORT_SYNC_MAX_NODES + 1)
      expect(other.json().report, 'but the report stays with the importer').toBeNull()
      expect(other.json().error).toBeNull()
      expect(other.body).not.toContain('Importer Secret Draft')
      expect(other.body, 'no archive file names').not.toMatch(/canvas/i)
    } finally {
      await deleteTuples(fgaClient, otherTuples).catch(() => {})
      await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub = ${OTHER_EDITOR}`.catch(() => {})
    }
  }, 600_000)

  it('records a failure in the row and releases the space', async () => {
    const res = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'doomed'))
    expect(res.statusCode).toBe(202)
    const { importId } = res.json()
    // Simulate storage losing the staged archive.
    await admin`UPDATE imports SET archive_key = NULL WHERE id = ${importId}`

    expect(await drain()).toBe(1)
    const row = await readImportStatus({ id: importId, tenantId: TENANT, spaceId: SPACE, readerSub: null })
    expect(row?.status, 'job is marked failed').toBe('failed')
    expect(row?.error, 'error recorded').toBeTruthy()

    const next = await post(SPACE, vaultOf(IMPORT_SYNC_MAX_NODES + 1, 'after-failure'))
    expect(next.statusCode, 'failed import releases the slot').toBe(202)
    await drain()
  }, 600_000)
})
