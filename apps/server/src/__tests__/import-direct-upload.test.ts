// Uses the real local S3.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'

import type { FastifyInstance } from 'fastify'
import { zipSync, strToU8 } from 'fflate'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { drainImportJobsInScope, readImportStatus, sweepAbandonedImportUploads, importMaxArchiveBytes, confirmImportUpload } from '../import/jobs.js'
import { ImportInvalidError, ImportTooLargeError } from '../import/index.js'
import type { StorageDriver } from '../storage/index.js'
import { privateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const storage = new LogicalStorageDriver()

let app: FastifyInstance
let TENANT: string
let SPACE: string
let SPACE_B: string
let dispose: () => Promise<void>
let H: { host: string; authorization: string; 'content-type': string }

const vaultOf = (n: number, prefix: string): Uint8Array => {
  const files: Record<string, Uint8Array> = {}
  for (let i = 0; i < n; i++) files[`${prefix} ${i}.md`] = strToU8(`# ${prefix} ${i}\n\nBody ${i}.\n`)
  return zipSync(files)
}
const drain = () => drainImportJobsInScope({ fga: fgaClient, storage, driver: new LogicalSearchDriver() })
const issue = (spaceId: string, sizeBytes: unknown, extra: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url: `/spaces/${spaceId}/imports/uploads`, headers: H, payload: { sizeBytes, ...extra } })
const confirm = (spaceId: string, importId: string) =>
  app.inject({ method: 'POST', url: `/spaces/${spaceId}/imports/${importId}/confirm`, headers: H, payload: {} })
const put = (url: string, body: Uint8Array) => fetch(url, { method: 'PUT', body: body as unknown as BodyInit, headers: { 'Content-Type': 'application/octet-stream' } })
const rowOf = async (id: string) => (await admin<{ status: string; archive_key: string | null; nodes_total: number }[]>`SELECT status, archive_key, nodes_total FROM imports WHERE id = ${id}`)[0]
const clearLimit = async () => { const keys = await app.valkey.keys(`rl:impup:${TENANT}:*`); if (keys.length) await app.valkey.del(...keys) }
const objectExists = async (key: string) => { try { await storage.headObject(key); return true } catch { return false } }

/** Issue and PUT a zip of `n` notes. */
async function issueAndUpload(spaceId: string, n: number, prefix: string) {
  const zip = vaultOf(n, prefix)
  const res = await issue(spaceId, zip.byteLength)
  expect(res.statusCode, res.body).toBe(201)
  const { importId, uploadUrl } = res.json() as { importId: string; uploadUrl: string }
  const up = await put(uploadUrl, zip)
  expect(up.status, 'signed PUT succeeds').toBe(200)
  return { importId, uploadUrl, zip }
}

// Small limits keep the over-cap and rate-limit cases cheap. Both are read per call.
const SAVED = { cap: process.env.IMPORT_MAX_ARCHIVE_BYTES, issue: process.env.IMPORT_UPLOAD_ISSUE_MAX }

beforeAll(async () => {
  process.env.IMPORT_MAX_ARCHIVE_BYTES = '65536'
  process.env.IMPORT_UPLOAD_ISSUE_MAX = '6'
  const t = await privateTenant(admin, 'timpupload')
  TENANT = t.id
  dispose = t.dispose
  H = t.H
  app = await buildApp(); await app.ready()
  await storage.ensureBucket()
  const mk = async (name: string) => (await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, ${name}) RETURNING id`)[0]!.id
  SPACE = await mk('Upload target')
  SPACE_B = await mk('Another space')
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`
  await admin`DELETE FROM pages WHERE tenant_id = ${TENANT}`
  await writeTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE_B}` },
  ])
}, 300_000)

afterAll(async () => {
  if (SAVED.cap === undefined) delete process.env.IMPORT_MAX_ARCHIVE_BYTES; else process.env.IMPORT_MAX_ARCHIVE_BYTES = SAVED.cap
  if (SAVED.issue === undefined) delete process.env.IMPORT_UPLOAD_ISSUE_MAX; else process.env.IMPORT_UPLOAD_ISSUE_MAX = SAVED.issue
  await deleteTuples(fgaClient, [
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
    { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE_B}` },
  ]).catch(() => {})
  await clearLimit()
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`.catch(() => {})
  await app.close()
  await dispose?.()
  await pool.end(); await admin.end()
}, 300_000)

describe('issue, PUT, confirm, job', () => {
  it('a small archive also runs as a job and creates its pages', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 3, 'direct')
    const pagesBefore = Number((await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM pages WHERE tenant_id = ${TENANT}`)[0]!.c)
    const res = await confirm(SPACE, importId)
    expect(res.statusCode, res.body).toBe(202)
    expect(res.json()).toMatchObject({ importId, status: 'queued' })
    const mid = Number((await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM pages WHERE tenant_id = ${TENANT}`)[0]!.c)
    expect(mid, 'confirm only queues the import').toBe(pagesBefore)
    expect((await rowOf(importId))?.status).toBe('queued')

    expect(await drain(), 'drain picked the job up').toBe(1)
    const done = await readImportStatus({ id: importId, tenantId: TENANT, spaceId: SPACE, readerSub: null })
    expect(done?.status).toBe('done')
    expect(done?.report?.pagesCreated).toBe(3)
    expect(done?.nodesTotal, 'worker fills in the count').toBe(3)
    const after = Number((await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM pages WHERE tenant_id = ${TENANT}`)[0]!.c)
    expect(after - pagesBefore).toBe(3)
    const row = await rowOf(importId)
    expect(row?.archive_key, 'staged archive released').toBeNull()
  }, 300_000)
})

describe('who is issued an upload URL', () => {
  it('a member without edit gets 403 and nothing is created', async () => {
    await clearLimit()
    const before = Number((await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM imports WHERE tenant_id = ${TENANT}`)[0]!.c)
    // dev-user is this private tenant's admin and space manager, so take both away for the duration.
    const tuples = [
      { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
      { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
      { user: `user:${USER}`, relation: 'admin', object: `tenant:${TENANT}` },
    ]
    // Keep view access, because an invisible space would answer 404 (import-space-not-found.test.ts).
    const viewer = { user: `user:${USER}`, relation: 'viewer_member', object: `space:${SPACE}` }
    await deleteTuples(fgaClient, tuples)
    await writeTuples(fgaClient, [viewer])
    try {
      const res = await issue(SPACE, 100)
      expect(res.statusCode, res.body).toBe(403)
      expect((res.json() as { uploadUrl?: string }).uploadUrl, 'no upload URL').toBeUndefined()
    } finally {
      await deleteTuples(fgaClient, [viewer]).catch(() => {})
      await writeTuples(fgaClient, tuples)
    }
    const after = Number((await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM imports WHERE tenant_id = ${TENANT}`)[0]!.c)
    expect(after, 'no row created').toBe(before)
  })

  it('rechecks permission at confirm and answers 403 if it was revoked after upload', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 2, 'revoked')
    const tuples = [
      { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
      { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
      { user: `user:${USER}`, relation: 'admin', object: `tenant:${TENANT}` },
    ]
    const viewer = { user: `user:${USER}`, relation: 'viewer_member', object: `space:${SPACE}` }
    await deleteTuples(fgaClient, tuples)
    await writeTuples(fgaClient, [viewer])
    try {
      const res = await confirm(SPACE, importId)
      expect(res.statusCode, res.body).toBe(403)
    } finally {
      await deleteTuples(fgaClient, [viewer]).catch(() => {})
      await writeTuples(fgaClient, tuples)
    }
    expect((await rowOf(importId))?.status, 'not queued').toBe('awaiting_upload')
  })

  it('only the issuing member can confirm an upload', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 2, 'notyours')
    await admin`UPDATE imports SET executor_sub = 'someone-else' WHERE id = ${importId}`
    const res = await confirm(SPACE, importId)
    expect(res.statusCode, res.body).toBe(404)
    expect((await rowOf(importId))?.status).toBe('awaiting_upload')
  })

  it('confirming through another space returns 404', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 2, 'wrongspace')
    const res = await confirm(SPACE_B, importId)
    expect(res.statusCode).toBe(404)
    expect((await rowOf(importId))?.status).toBe('awaiting_upload')
  })
})

describe('upload size checks', () => {
  it('rejects a bad or over-cap declared size at issue (400 / 413) before anything is written', async () => {
    await clearLimit()
    expect((await issue(SPACE, 0)).statusCode).toBe(400)
    expect((await issue(SPACE, -5)).statusCode).toBe(400)
    expect((await issue(SPACE, 'lots')).statusCode).toBe(400)
    expect((await issue(SPACE, 1.5)).statusCode).toBe(400)
    expect(importMaxArchiveBytes(), 'small ceiling in effect').toBe(65536)
    expect((await issue(SPACE, importMaxArchiveBytes() + 1)).statusCode).toBe(413)
  })

  it('storage rejects a body that differs from the signed length', async () => {
    await clearLimit()
    const res = await issue(SPACE, 10)
    const { importId, uploadUrl } = res.json() as { importId: string; uploadUrl: string }
    const wrong = await put(uploadUrl, new Uint8Array(4000))
    expect(wrong.status, 'longer body refused').toBe(403)
    const key = (await rowOf(importId))!.archive_key!
    expect(await objectExists(key), 'nothing stored').toBe(false)
  })

  it('confirm before the upload is 409', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const c = await confirm(SPACE, importId)
    expect(c.statusCode, c.body).toBe(409)
    expect((await rowOf(importId))?.status).toBe('awaiting_upload')
  })

  it('an object that differs from the declared size is deleted and refused', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    // A server-side write stands in for a bug or race that bypasses the signed length.
    await storage.putObject(key, new Uint8Array(500), 'application/zip')
    const c = await confirm(SPACE, importId)
    expect(c.statusCode, c.body).toBe(400)
    expect(await objectExists(key), 'object removed').toBe(false)
    expect(await rowOf(importId), 'row removed').toBeUndefined()
  })

  it('an object over the ceiling is refused with 413 and removed', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await storage.putObject(key, new Uint8Array(importMaxArchiveBytes() + 10), 'application/zip')
    const c = await confirm(SPACE, importId)
    expect(c.statusCode, c.body).toBe(413)
    expect(await objectExists(key)).toBe(false)
  })
})

describe('the slot, expiry and cleanup', () => {
  it('a second confirm for a busy space gets 409 and stays awaiting', async () => {
    await clearLimit()
    await admin`DELETE FROM imports WHERE tenant_id = ${TENANT} AND status IN ('queued','running')`
    const a = await issueAndUpload(SPACE_B, 2, 'busy-a')
    const b = await issueAndUpload(SPACE_B, 2, 'busy-b')
    expect((await confirm(SPACE_B, a.importId)).statusCode).toBe(202)
    const second = await confirm(SPACE_B, b.importId)
    expect(second.statusCode, second.body).toBe(409)
    expect((second.json() as { running: { id: string } }).running.id).toBe(a.importId)
    expect((await rowOf(b.importId))?.status).toBe('awaiting_upload')
    expect(await drain()).toBe(1) // free the slot
  }, 300_000)

  it('an expired upload cannot be confirmed (404)', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 2, 'expired')
    await admin`UPDATE imports SET upload_expires_at = now() - interval '1 minute' WHERE id = ${importId}`
    expect((await confirm(SPACE, importId)).statusCode).toBe(404)
  })

  it('the sweep removes abandoned uploads and leaves live rows', async () => {
    await clearLimit()
    const abandoned = await issueAndUpload(SPACE, 2, 'abandoned')
    const abandonedKey = (await rowOf(abandoned.importId))!.archive_key!
    const fresh = await issueAndUpload(SPACE, 2, 'fresh')
    const freshKey = (await rowOf(fresh.importId))!.archive_key!
    await admin`UPDATE imports SET upload_expires_at = now() - interval '1 hour' WHERE id = ${abandoned.importId}`
    expect(await objectExists(abandonedKey), 'object exists before the sweep').toBe(true)

    const swept = await sweepAbandonedImportUploads({ storage })
    expect(swept).toBeGreaterThanOrEqual(1)
    expect(await rowOf(abandoned.importId), 'row removed').toBeUndefined()
    expect(await objectExists(abandonedKey), 'object removed').toBe(false)
    expect((await rowOf(fresh.importId))?.status, 'unexpired upload untouched').toBe('awaiting_upload')
    expect(await objectExists(freshKey)).toBe(true)
  })

  it('the drain runs the sweep', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 2, 'drain-sweep')
    await admin`UPDATE imports SET upload_expires_at = now() - interval '1 hour' WHERE id = ${importId}`
    await drain()
    expect(await rowOf(importId)).toBeUndefined()
  })
})

describe('upload URL issuance is rate limited', () => {
  it('the 7th issue inside the window is 429', async () => {
    await clearLimit()
    const codes: number[] = []
    for (let i = 0; i < 7; i++) codes.push((await issue(SPACE, 100)).statusCode)
    expect(codes.slice(0, 6).every((c) => c === 201), JSON.stringify(codes)).toBe(true)
    expect(codes[6]).toBe(429)
    await clearLimit()
  })
})

// The other size tests also fail the declared-size check, so these keep declared and actual size equal
// to exercise the ceiling check on its own.
describe('the ceiling is enforced at confirm', () => {
  const withCeiling = async <T>(bytes: number, fn: () => Promise<T>): Promise<T> => {
    const before = process.env.IMPORT_MAX_ARCHIVE_BYTES
    process.env.IMPORT_MAX_ARCHIVE_BYTES = String(bytes)
    try { return await fn() } finally { process.env.IMPORT_MAX_ARCHIVE_BYTES = before }
  }

  it('a ceiling lowered after issue gives 413 and removes object and row', async () => {
    await clearLimit()
    const res = await issue(SPACE, 1000)
    expect(res.statusCode, res.body).toBe(201)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await storage.putObject(key, new Uint8Array(1000), 'application/zip')
    const c = await withCeiling(500, () => confirm(SPACE, importId))
    expect(c.statusCode, c.body).toBe(413)
    expect(await objectExists(key), 'object removed').toBe(false)
    expect(await rowOf(importId), 'row removed').toBeUndefined()
  })

  it('an over-ceiling object with no declared size gives 413 and is removed', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await admin`UPDATE imports SET declared_bytes = NULL WHERE id = ${importId}`
    await storage.putObject(key, new Uint8Array(importMaxArchiveBytes() + 10), 'application/zip')
    const c = await confirm(SPACE, importId)
    expect(c.statusCode, c.body).toBe(413)
    expect(await objectExists(key)).toBe(false)
    expect(await rowOf(importId)).toBeUndefined()
  })

  it('an upload exactly at the ceiling is accepted', async () => {
    await clearLimit()
    const res = await issue(SPACE, 800)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await storage.putObject(key, new Uint8Array(800), 'application/zip')
    const c = await withCeiling(800, () => confirm(SPACE, importId))
    expect(c.statusCode, c.body).toBe(202)
    await admin`DELETE FROM imports WHERE id = ${importId}`
    await storage.deleteObject(key).catch(() => {})
  })
})

// The row is the only record of the object key, so a failed delete must keep it for a later sweep.
describe('a failed object delete keeps the row instead of orphaning the object', () => {
  const failing = (): StorageDriver => {
    const d = Object.create(storage) as StorageDriver
    d.deleteObject = async () => { throw new Error('storage is down') }
    return d
  }
  const expire = (id: string) => admin`UPDATE imports SET upload_expires_at = now() - interval '1 hour' WHERE id = ${id}`

  it('a failed delete in the sweep keeps row and object until the next sweep', async () => {
    await clearLimit()
    const { importId } = await issueAndUpload(SPACE, 2, 'sweep-fail')
    const key = (await rowOf(importId))!.archive_key!
    await expire(importId)
    const first = await sweepAbandonedImportUploads({ storage: failing() })
    expect(first, 'nothing was removed').toBe(0)
    expect(await rowOf(importId), 'row kept').toBeDefined()
    expect(await objectExists(key), 'object kept').toBe(true)
    const second = await sweepAbandonedImportUploads({ storage })
    expect(second).toBeGreaterThanOrEqual(1)
    expect(await rowOf(importId), 'row removed on retry').toBeUndefined()
    expect(await objectExists(key), 'object removed on retry').toBe(false)
  })

  it('wrong size with storage down is 400 and keeps the row for the sweep', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await storage.putObject(key, new Uint8Array(500), 'application/zip')
    await expect(confirmImportUpload({ storage: failing() }, { tenantId: TENANT, spaceId: SPACE, userId: USER, importId })).rejects.toBeInstanceOf(ImportInvalidError)
    expect(await rowOf(importId), 'row kept').toBeDefined()
    expect(await objectExists(key), 'object kept').toBe(true)
    await expire(importId)
    await sweepAbandonedImportUploads({ storage })
    expect(await rowOf(importId)).toBeUndefined()
    expect(await objectExists(key)).toBe(false)
  })

  it('over ceiling with storage down is 413 and keeps row and object', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await storage.putObject(key, new Uint8Array(importMaxArchiveBytes() + 10), 'application/zip')
    await expect(confirmImportUpload({ storage: failing() }, { tenantId: TENANT, spaceId: SPACE, userId: USER, importId })).rejects.toBeInstanceOf(ImportTooLargeError)
    expect(await rowOf(importId)).toBeDefined()
    expect(await objectExists(key)).toBe(true)
    await expire(importId)
    await sweepAbandonedImportUploads({ storage })
    expect(await rowOf(importId)).toBeUndefined()
    expect(await objectExists(key)).toBe(false)
  })

  it('with healthy storage a refused upload is removed at once', async () => {
    await clearLimit()
    const res = await issue(SPACE, 100)
    const { importId } = res.json() as { importId: string }
    const key = (await rowOf(importId))!.archive_key!
    await storage.putObject(key, new Uint8Array(500), 'application/zip')
    await expect(confirmImportUpload({ storage }, { tenantId: TENANT, spaceId: SPACE, userId: USER, importId })).rejects.toBeInstanceOf(ImportInvalidError)
    expect(await rowOf(importId)).toBeUndefined()
    expect(await objectExists(key)).toBe(false)
  })
})
