// A duplicate and a page made from a template own copies of the files their body shows, so
// trashing or deleting the source page leaves them intact. Measured against the real S3-compatible
// store of the server-test stack. The copy never widens access: a file whose page the creator cannot
// view is not copied, and a reader of the copy cannot fetch the source's files by id.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { fgaClient, writeTuples, deleteObjectTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver, makeS3Key } from '../storage/driver.js'
import { drainStoragePurgeOutbox, PURGE_GRACE_DAYS } from '../storage/purge-outbox.js'
import { createPage, trashPage, permanentlyDeletePage } from '../routes/pages.js'
import { createSpace } from '../routes/spaces.js'
import { saveTemplate } from '../routes/templates.js'
import { downloadAttachment, deleteAttachment } from '../routes/attachments.js'
import { ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const STAMP = Date.now().toString(36)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical', seatQuantity: null }) as Tenant

const EDITOR = 'attcopy-editor' // edits the space, views the source, not the private page
const READER = 'attcopy-reader' // views only the copy

let A: PrivateTenant
let B: PrivateTenant
let db: TenantDb
let dbB: TenantDb
let spaceId: string
const keys: string[] = []

const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n])

async function present(key: string): Promise<boolean> {
  try { await storage.headObject(key); return true } catch { return false }
}
async function draftMd(pageId: string): Promise<string> {
  const [r] = await admin<{ ydoc: Buffer | null }[]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
  if (!r?.ydoc) return ''
  const doc = new Y.Doc(); Y.applyUpdate(doc, new Uint8Array(r.ydoc)); return doc.getText('content').toString()
}
// A confirmed attachment on `pageId` whose object really is in the store.
async function attach(tenantId: string, pageId: string, n: number): Promise<{ id: string; key: string }> {
  const [{ id }] = await admin<[{ id: string }]>`SELECT gen_random_uuid()::text AS id`
  const key = makeS3Key(tenantId, pageId, id, `img-${n}.png`)
  await storage.putObject(key, PNG(n), 'image/png')
  keys.push(key)
  await admin`INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at, inline_kind)
              VALUES (${id}, ${tenantId}, ${pageId}, ${`img-${n}.png`}, 'image/png', ${PNG(n).byteLength}, ${key}, 'confirmed', now(), 'image')`
  return { id, key }
}
// The published shape: row, the page's `space` tuple and the published pair, so space members view it.
async function publish(pageId: string, md: string): Promise<void> {
  await admin`UPDATE pages SET published_md = ${md}, published_at = now() WHERE id = ${pageId}`
  await writeTuples(fgaClient, [
    { user: `space:${spaceId}`, relation: 'space', object: `page:${pageId}` },
    { user: 'user:*', relation: 'published', object: `page:${pageId}` },
    { user: 'share_link:*', relation: 'published', object: `page:${pageId}` },
  ])
}
const attachmentRows = (pageId: string) =>
  admin<{ id: string; s3_key: string; status: string }[]>`SELECT id, s3_key, status FROM attachments WHERE page_id = ${pageId}`
// Drain as if the grace had passed for every intent of this tenant.
async function drainPastGrace(tenantId: string): Promise<void> {
  await admin`UPDATE storage_purge_outbox SET created_at = now() - make_interval(days => ${PURGE_GRACE_DAYS + 1}) WHERE tenant_id = ${tenantId}`
  await drainStoragePurgeOutbox(storage, { batch: 500 })
}

beforeAll(async () => {
  A = await privateTenant(admin, 'tattcopy')
  B = await privateTenant(admin, 'tattcopyb')
  db = await acquireTenantDb(asTenant(A.id))
  dbB = await acquireTenantDb(asTenant(B.id))
  await storage.ensureBucket()
  spaceId = (await createSpace(db, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: `attcopy-${STAMP}` })).id
  await ensureMembers(A.id, [EDITOR, READER])
  await writeTuples(fgaClient, [{ user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` }])
}, 120_000)

afterAll(async () => {
  const pages = (await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ANY(${[A.id, B.id]})`).map((r) => r.id)
  for (const id of pages) await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  const copied = await admin<{ s3_key: string }[]>`SELECT s3_key FROM attachments WHERE tenant_id = ANY(${[A.id, B.id]})`
  for (const k of [...keys, ...copied.map((r) => r.s3_key)]) await storage.deleteObject(k).catch(() => {})
  await db?.release(); await dbB?.release()
  await A?.dispose().catch(() => {}); await B?.dispose().catch(() => {})
  await admin.end(); await pool.end()
}, 120_000)

describe('a duplicate owns copies of its files', () => {
  it('survives trashing, purging and the storage drain of the source', async () => {
    const src = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'src' })).id
    const img = await attach(A.id, src, 1)
    const file = await attach(A.id, src, 2)
    await publish(src, `# src\n\n![shot](wks-attachment:${img.id})\n\n[report](wks-attachment:${file.id}?download=1)\n`)

    const dup = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', fromPageId: src, storage })).id
    const rows = await attachmentRows(dup)
    expect(rows, 'the duplicate owns one row per file its body shows').toHaveLength(2)
    const body = await draftMd(dup)
    for (const r of rows) {
      expect([img.id, file.id], 'a copy has its own id').not.toContain(r.id)
      expect(r.status).toBe('confirmed')
      expect(body, 'the body points at the copy').toContain(`wks-attachment:${r.id}`)
      expect(await present(r.s3_key), 'the copy is in the store').toBe(true)
    }
    expect(body, 'no reference to the source remains').not.toContain(img.id)
    expect(body).not.toContain(file.id)
    expect(body, 'the query string survives the rewrite').toMatch(/\?download=1\)/)

    await trashPage(db, fgaClient, driver, { pageId: src, userId: 'dev-user' })
    for (const r of rows) await expect(downloadAttachment(db, storage, fgaClient, { id: r.id, subject: 'user:dev-user' })).resolves.toBeTruthy()
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: src, userId: 'dev-user' })
    await drainPastGrace(A.id)

    expect(await present(img.key), 'the source file was purged with its page').toBe(false)
    for (const r of rows) {
      expect(await present(r.s3_key), 'the copy outlives the source in the real store').toBe(true)
      const got = await downloadAttachment(db, storage, fgaClient, { id: r.id, subject: 'user:dev-user' })
      expect(got.downloadUrl).toBeTruthy()
    }
  }, 60_000)

  it('deleting a file from the source panel leaves the copy', async () => {
    const src = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'src2' })).id
    const img = await attach(A.id, src, 3)
    await publish(src, `![a](wks-attachment:${img.id})`)
    const dup = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', fromPageId: src, storage })).id
    const [copy] = await attachmentRows(dup)
    expect(copy).toBeTruthy()
    await deleteAttachment(db, fgaClient, { id: img.id, userId: 'dev-user' })
    await drainPastGrace(A.id)
    expect(await present(img.key)).toBe(false)
    expect(await present(copy!.s3_key)).toBe(true)
  }, 60_000)
})

describe('a page made from a template owns copies of its files', () => {
  it('survives the purge of the template\'s source page', async () => {
    const src = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'tsrc' })).id
    const img = await attach(A.id, src, 4)
    await publish(src, `![t](wks-attachment:${img.id})`)
    const tpl = await saveTemplate(db, fgaClient, { tenantId: A.id, userId: 'dev-user', fromPageId: src, name: `tpl-${STAMP}`, scope: 'personal' })
    const made = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', templateId: tpl.id, storage })).id
    const [copy] = await attachmentRows(made)
    expect(copy, 'the page made from the template owns a copy').toBeTruthy()
    expect(await draftMd(made)).toContain(`wks-attachment:${copy!.id}`)

    await trashPage(db, fgaClient, driver, { pageId: src, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: src, userId: 'dev-user' })
    await drainPastGrace(A.id)
    expect(await present(img.key)).toBe(false)
    expect(await present(copy!.s3_key)).toBe(true)
    await expect(downloadAttachment(db, storage, fgaClient, { id: copy!.id, subject: 'user:dev-user' })).resolves.toBeTruthy()
  }, 60_000)
})

describe('the copy never widens access', () => {
  it('a reader of the copy cannot fetch the source\'s file by id, only the copy', async () => {
    const src = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'src3' })).id
    const img = await attach(A.id, src, 5)
    await publish(src, `![r](wks-attachment:${img.id})`)
    const dup = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', fromPageId: src, storage })).id
    // READER may view the duplicate only. The source is published in a space READER is not in.
    await writeTuples(fgaClient, [{ user: `user:${READER}`, relation: 'manage_direct', object: `page:${dup}` }])
    const [copy] = await attachmentRows(dup)
    await expect(downloadAttachment(db, storage, fgaClient, { id: copy!.id, subject: `user:${READER}` })).resolves.toBeTruthy()
    await expect(downloadAttachment(db, storage, fgaClient, { id: img.id, subject: `user:${READER}` })).rejects.toMatchObject({ statusCode: 404 })
  }, 60_000)

  it('does not copy a file whose own page the creator cannot view, and leaves its reference as it was', async () => {
    // A draft of dev-user's: EDITOR cannot view it.
    const hidden = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'hidden' })).id
    const secret = await attach(A.id, hidden, 6)
    const src = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'src4' })).id
    const mine = await attach(A.id, src, 7)
    await publish(src, `![s](wks-attachment:${secret.id}) ![m](wks-attachment:${mine.id})`)

    const dup = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: EDITOR, fromPageId: src, storage })).id
    const rows = await attachmentRows(dup)
    expect(rows, 'only the file EDITOR may view is copied').toHaveLength(1)
    const body = await draftMd(dup)
    expect(body).toContain(`wks-attachment:${rows[0]!.id}`)
    expect(body, 'the unviewable reference is left untouched (still 404 for EDITOR)').toContain(`wks-attachment:${secret.id}`)
    await expect(downloadAttachment(db, storage, fgaClient, { id: secret.id, subject: `user:${EDITOR}` })).rejects.toMatchObject({ statusCode: 404 })
  }, 60_000)

  it('does not copy another tenant\'s file named in the body', async () => {
    const spaceB = (await createSpace(dbB, fgaClient, { tenantId: B.id, userId: 'dev-user', plan: 'business', name: `attcopyb-${STAMP}` })).id
    const pageB = (await createPage(dbB, fgaClient, driver, { tenantId: B.id, spaceId: spaceB, userId: 'dev-user', title: 'b' })).id
    const foreign = await attach(B.id, pageB, 8)
    const src = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', title: 'src5' })).id
    await publish(src, `![x](wks-attachment:${foreign.id})`)
    const dup = (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId: 'dev-user', fromPageId: src, storage })).id
    expect(await attachmentRows(dup), 'tenant B\'s file is not copied into tenant A').toHaveLength(0)
    const inA = await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE tenant_id = ${A.id} AND filename = 'img-8.png'`
    expect(inA[0]!.n).toBe(0)
    await deleteObjectTuples(fgaClient, `space:${spaceB}`).catch(() => {})
  }, 60_000)
})
