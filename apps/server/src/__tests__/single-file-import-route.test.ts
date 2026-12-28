// Single Markdown, HTML and Word files through the real import routes (parsing is covered in
// single-file-import.test.ts). Checks the stored body, attachment rows, problem codes, the DOCX job path
// (including timeouts), `.bin` staging for direct uploads, and the same authz rules as archives.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { strToU8 } from 'fflate'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { buildApp } from '../app.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { drainImportJobsInScope, readImportStatus } from '../import/jobs.js'
import { importMaxTextFileBytes } from '../import/file-import.js'
import { privateTenant } from './helpers/private-tenant.js'
import { buildDocx, heading, para, run, picture, PNG_1PX } from './helpers/docx-fixture.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const USER = 'dev-user'
const storage = new LogicalStorageDriver()

let app: FastifyInstance
let TENANT: string
let SPACE: string
let VIEWER_SPACE: string
let dispose: () => Promise<void>
let H: { host: string; authorization: string; 'content-type': string }

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64')
const postFile = (spaceId: string, bytes: Uint8Array, fileName: string, headers: Record<string, string> = H) =>
  app.inject({ method: 'POST', url: `/spaces/${spaceId}/import`, headers, payload: { fileBase64: b64(bytes), fileName } })
const drain = () => drainImportJobsInScope({ fga: fgaClient, storage, driver: new LogicalSearchDriver() })
const pageCount = async (spaceId: string) =>
  Number((await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM pages WHERE space_id = ${spaceId}`)[0]!.c)

// The upload rate bucket lives in Valkey and outlives a run.
const clearIssueLimit = async () => { const keys = await app.valkey.keys(`rl:impup:${TENANT}:*`); if (keys.length) await app.valkey.del(...keys) }

/** The stored draft body: the Y.Text the editor opens, decoded from the row. */
async function storedBody(pageId: string): Promise<string> {
  const [row] = await admin<{ ydoc: Buffer }[]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
  const doc = new Y.Doc()
  Y.applyUpdate(doc, new Uint8Array(row!.ydoc))
  return doc.getText('content').toString()
}
async function pageTitled(spaceId: string, title: string) {
  const rows = await admin<{ id: string; published_md: string | null }[]>`
    SELECT id, published_md FROM pages WHERE space_id = ${spaceId} AND title = ${title} ORDER BY created_at DESC LIMIT 1`
  return rows[0] ?? null
}

const GRANTS = () => [
  { user: `user:${USER}`, relation: 'editor_member', object: `space:${SPACE}` },
  { user: `user:${USER}`, relation: 'manager', object: `space:${SPACE}` },
  { user: `user:${USER}`, relation: 'viewer', object: `space:${VIEWER_SPACE}` },
]

beforeAll(async () => {
  const t = await privateTenant(admin, 'impsingle')
  TENANT = t.id
  dispose = t.dispose
  H = t.H
  app = await buildApp(); await app.ready()
  await storage.ensureBucket()
  const mk = async (name: string) => (await admin<{ id: string }[]>`
    INSERT INTO spaces (id, tenant_id, name) VALUES (gen_random_uuid()::text, ${TENANT}, ${name}) RETURNING id`)[0]!.id
  SPACE = await mk('Single-file target')
  VIEWER_SPACE = await mk('Read only here')
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`
  await clearIssueLimit()
  await writeTuples(fgaClient, GRANTS())
}, 300_000)

afterAll(async () => {
  await deleteTuples(fgaClient, GRANTS()).catch(() => {})
  await admin`DELETE FROM imports WHERE tenant_id = ${TENANT}`.catch(() => {})
  await clearIssueLimit()
  await app.close()
  await dispose?.()
  await pool.end(); await admin.end()
}, 300_000)

describe('Markdown and HTML through the synchronous route', () => {
  it('stores a .md file as one page, without the heading that repeats its name', async () => {
    const md = '# Field notes\n\nA [link](https://example.com).\n'
    const res = await postFile(SPACE, strToU8(md), 'Field notes.md')
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ pagesCreated: 1 })
    const page = await pageTitled(SPACE, 'Field notes')
    expect(page, 'page should be titled after the file').toBeTruthy()
    expect(await storedBody(page!.id)).toBe('A [link](https://example.com).\n')
  }, 120_000)

  it('strips executable HTML and stores a data PNG as an attachment', async () => {
    const html = `<!doctype html><html><body>
      <h1 onclick="alert(1)">Hostile</h1>
      <script>alert('script')</script>
      <p style="color:red">x <img src=x onerror="alert('img')"> <a href="javascript:alert('href')">bad</a></p>
      <svg onload="alert('svg')"></svg>
      <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svgdata">
      <img src="data:image/png;base64,${b64(PNG_1PX)}" alt="dot">
    </body></html>`
    const res = await postFile(SPACE, strToU8(html), 'hostile.html')
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ pagesCreated: 1, attachmentsImported: 1 })
    const page = await pageTitled(SPACE, 'hostile')
    const body = await storedBody(page!.id)
    for (const bad of ['alert(', 'javascript:', '<svg', 'onerror', 'onload', 'onclick', 'style=', 'color:red', 'data:image/svg', '<script']) {
      expect(body, `${bad} reached the stored body`).not.toContain(bad)
    }
    expect(body).toContain('# Hostile')
    // The PNG is an attachment row at a server-generated key, and the body points at it.
    const atts = await admin<{ id: string; s3_key: string; content_type: string }[]>`
      SELECT id, s3_key, content_type FROM attachments WHERE page_id = ${page!.id}`
    expect(atts).toHaveLength(1)
    expect(atts[0]!.content_type).toBe('image/png')
    expect(atts[0]!.s3_key.startsWith(`${TENANT}/`), 'the key is the server\'s, under the tenant').toBe(true)
    expect(body).toContain(`![dot](wks-attachment:${atts[0]!.id})`)
  }, 120_000)

  it('returns a code for .doc, non-UTF-8, unsupported and oversized files', async () => {
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])
    const cases: [Uint8Array, string, number, string][] = [
      [ole, 'old.doc', 400, 'legacy_doc'],
      [PNG_1PX, 'notes.md', 400, 'not_utf8'],
      [PNG_1PX, 'photo.png', 400, 'unsupported_type'],
    ]
    for (const [bytes, name, status, code] of cases) {
      const res = await postFile(SPACE, bytes, name)
      expect(res.statusCode, `${name}: ${res.body}`).toBe(status)
      expect(res.json().code, name).toBe(code)
    }
    const before = await pageCount(SPACE)
    const over = new Uint8Array(importMaxTextFileBytes() + 1).fill(0x61)
    const big = await postFile(SPACE, over, 'big.md')
    expect(big.statusCode, big.body).toBe(413)
    expect(big.json()).toMatchObject({ code: 'file_too_large', limitBytes: importMaxTextFileBytes() })
    expect(await pageCount(SPACE), 'a refused file creates nothing').toBe(before)
  }, 120_000)
})

describe('DOCX always takes the job path', () => {
  const docx = () => buildDocx({
    title: 'Word plan',
    body: heading(1, 'Plan') + para(run('Body text.')) + para(picture('rIdImg')),
    rels: { rIdImg: { type: 'image', target: 'media/image1.png', bytes: PNG_1PX } },
  })

  it('returns 202 and creates the page with its image after the drain', async () => {
    const res = await postFile(SPACE, docx(), 'plan.docx')
    expect(res.statusCode, res.body).toBe(202)
    const { importId } = res.json() as { importId: string }
    const [row] = await admin<{ archive_key: string; source_name: string }[]>`SELECT archive_key, source_name FROM imports WHERE id = ${importId}`
    expect(row!.archive_key).toBe(`imports/${TENANT}/${importId}.bin`)
    expect(row!.source_name).toBe('plan.docx')
    expect(await drain()).toBe(1)
    const done = await readImportStatus({ id: importId, tenantId: TENANT, spaceId: SPACE, readerSub: null })
    expect(done?.status, JSON.stringify(done)).toBe('done')
    expect(done?.report).toMatchObject({ pagesCreated: 1, attachmentsImported: 1 })
    const page = await pageTitled(SPACE, 'Word plan')
    const body = await storedBody(page!.id)
    expect(body).toMatch(/^# Plan\n\nBody text\.\n\n!\[pic\]\(wks-attachment:[^)]+\)\n$/)
  }, 120_000)

  it('marks a timed-out conversion as failed with conversion_timed_out', async () => {
    const saved = process.env.IMPORT_DOCX_TIMEOUT_MS
    process.env.IMPORT_DOCX_TIMEOUT_MS = '1'
    try {
      const res = await postFile(SPACE, docx(), 'slow.docx')
      expect(res.statusCode, res.body).toBe(202)
      const { importId } = res.json() as { importId: string }
      expect(await drain()).toBe(1)
      const status = await app.inject({ method: 'GET', url: `/spaces/${SPACE}/imports/${importId}`, headers: H })
      expect(status.statusCode).toBe(200)
      expect(status.json()).toMatchObject({ status: 'failed', errorCode: 'conversion_timed_out' })
    } finally {
      if (saved === undefined) delete process.env.IMPORT_DOCX_TIMEOUT_MS; else process.env.IMPORT_DOCX_TIMEOUT_MS = saved
    }
  }, 120_000)
})

describe('direct upload of a single file', () => {
  const issue = (sizeBytes: number, fileName?: string) =>
    app.inject({ method: 'POST', url: `/spaces/${SPACE}/imports/uploads`, headers: H, payload: { sizeBytes, ...(fileName ? { fileName } : {}) } })

  it('stages opaque bytes under .bin, and the job reads the file by its content and name', async () => {
    const md = strToU8('# Uploaded\n\nfrom the browser\n')
    const res = await issue(md.byteLength, 'uploaded note.md')
    expect(res.statusCode, res.body).toBe(201)
    const { importId, uploadUrl } = res.json() as { importId: string; uploadUrl: string }
    const put = await fetch(uploadUrl, { method: 'PUT', body: md as unknown as BodyInit, headers: { 'Content-Type': 'application/octet-stream' } })
    expect(put.status, 'PUT should be signed for octet-stream').toBe(200)
    const confirm = await app.inject({ method: 'POST', url: `/spaces/${SPACE}/imports/${importId}/confirm`, headers: H, payload: {} })
    expect(confirm.statusCode, confirm.body).toBe(202)
    expect(await drain()).toBe(1)
    expect((await readImportStatus({ id: importId, tenantId: TENANT, spaceId: SPACE, readerSub: null }))?.status).toBe('done')
    const page = await pageTitled(SPACE, 'uploaded note')
    expect(await storedBody(page!.id)).toBe('# Uploaded\n\nfrom the browser\n')
  }, 120_000)

  it('rejects early from the name and declared size', async () => {
    const legacy = await issue(100, 'old.doc')
    expect(legacy.statusCode).toBe(400)
    expect(legacy.json().code).toBe('legacy_doc')
    const pdf = await issue(100, 'paper.pdf')
    expect(pdf.statusCode).toBe(400)
    expect(pdf.json().code).toBe('unsupported_type')
    const big = await issue(importMaxTextFileBytes() + 1, 'big.md')
    expect(big.statusCode).toBe(413)
    expect(big.json()).toMatchObject({ code: 'file_too_large', limitBytes: importMaxTextFileBytes() })
  }, 120_000)
})

describe('single-file import authz', () => {
  const md = strToU8('# Should not land\n')

  it('refuses a guest share-link token', async () => {
    const before = await pageCount('demo_space')
    const tok = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 },
      { tenantId: 'tenant_dev', shareLinkId: 'demo_edit_temp', resource: { type: 'page', id: 'demo' }, capability: 'edit' })
    const headers = { host: 'dev.localhost', authorization: `Bearer ${tok}`, 'content-type': 'application/json' }
    for (const [bytes, name] of [[md, 'guest.md'], [buildDocx({ body: para(run('x')) }), 'guest.docx']] as const) {
      const res = await postFile('demo_space', bytes, name, headers)
      expect(res.statusCode, `${name}: ${res.body}`).toBe(401)
    }
    expect(await pageCount('demo_space'), 'nothing was created').toBe(before)
    const [{ c }] = await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM imports WHERE space_id = 'demo_space'`
    expect(c, 'nothing should be queued').toBe('0')
  }, 120_000)

  it('refuses a space viewer (403) on both paths', async () => {
    const sync = await postFile(VIEWER_SPACE, md, 'viewer.md')
    expect(sync.statusCode, sync.body).toBe(403)
    const job = await postFile(VIEWER_SPACE, buildDocx({ body: para(run('x')) }), 'viewer.docx')
    expect(job.statusCode, job.body).toBe(403)
    expect(await pageCount(VIEWER_SPACE)).toBe(0)
    const [{ c }] = await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM imports WHERE space_id = ${VIEWER_SPACE}`
    expect(c, 'nothing should be staged').toBe('0')
  }, 120_000)

  // The import gate returns the same 404 for another tenant's space, a hidden space and a missing one
  // (viewers get 403), so existence is not revealed.
  it('answers another tenant\'s space like a missing one', async () => {
    const before = await pageCount('acme_space')
    const word = () => buildDocx({ body: para(run('x')) })
    const answers: string[] = []
    for (const space of ['acme_space', 'no-such-space-import']) {
      const sync = await postFile(space, md, 'cross.md')
      const job = await postFile(space, word(), 'cross.docx')
      expect([sync.statusCode, job.statusCode], `${space}: ${sync.body} ${job.body}`).toEqual([404, 404])
      answers.push(JSON.stringify([sync.json(), job.json()]))
    }
    expect(answers[0], 'responses should match').toBe(answers[1])
    expect(await pageCount('acme_space')).toBe(before)
    const [{ c }] = await admin<{ c: string }[]>`SELECT count(*)::text AS c FROM imports WHERE space_id = 'acme_space'`
    expect(c, 'nothing should be staged').toBe('0')
  }, 120_000)
})
