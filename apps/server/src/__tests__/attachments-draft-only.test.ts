// An attachment uploaded while editing is as private as the draft: a reader who cannot edit the page
// sees only attachments a published body references, by list, by id (download and inline), on the
// member, share-link guest and public surfaces alike. Editors see everything. Every refusal is the
// same 404 as a missing attachment. Real Postgres, OpenFGA, storage and Fastify.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, publishPage, setPagePublic, setPagePrivate } from '../routes/pages.js'
import { presignAttachment, confirmAttachment, downloadAttachment, inlineAttachment, listAttachments, deleteAttachment, bodyReferencesAttachment } from '../routes/attachments.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
const PDF = '%PDF-1.4\n%draft-only test\n'

let pt: PrivateTenant, other: PrivateTenant, db: TenantDb, app: FastifyInstance
let spaceId: string, page: string, referrer: string, hiddenReferrer: string
// published: in page's published body. draftOnly: only in its draft. panelOnly: in no body.
// crossRef: on page, referenced only by `referrer`'s published body. hiddenRef: on page, referenced
// only by a published page the readers cannot view.
let published: string, draftOnly: string, panelOnly: string, crossRef: string, hiddenRef: string

const VIEWER = 'user:attdo-viewer'
const EDITOR = 'user:attdo-editor'
const VIEW_LINK = 'share_link:attdo-view'
const EDIT_LINK = 'share_link:attdo-edit'
const grants: { user: string; relation: string; object: string }[] = []
const now = () => ({ current_time: new Date().toISOString() })
const ref = (id: string) => `[file](wks-attachment:${id})`

async function upload(name: string): Promise<string> {
  const { attachmentId, uploadUrl } = await presignAttachment(db, storage, fgaClient, {
    tenantId: pt.id, plan: 'business', pageId: page, userId: 'dev-user', filename: name, contentType: 'application/pdf',
  })
  const res = await fetch(uploadUrl, { method: 'PUT', body: PDF, headers: { 'Content-Type': 'application/pdf' } })
  if (!res.ok) throw new Error(`upload failed: ${res.status}`)
  await confirmAttachment(db, storage, fgaClient, { id: attachmentId, tenantId: pt.id, userId: 'dev-user' })
  return attachmentId
}
async function publishBody(pageId: string, md: string): Promise<void> {
  await admin`UPDATE pages SET ydoc = ${ydoc(md)} WHERE id = ${pageId}`
  await publishPage(db, fgaClient, driver, storage, { pageId, subject: 'user:dev-user', createdBy: 'user:dev-user' })
}
const mkArgs = (pageId: string) => ({ pageId, tenantId: pt.id, userId: 'dev-user', plan: 'business' })
const notFound = { statusCode: 404, message: 'not found' }

beforeAll(async () => {
  await storage.ensureBucket()
  pt = await privateTenant(admin, 'attdo')
  other = await privateTenant(admin, 'attdox')
  db = await acquireTenantDb(asTenant(pt.id))
  for (const t of [pt.id, other.id]) {
    await admin`INSERT INTO tenant_settings (tenant_id, public_enabled) VALUES (${t}, true)
                ON CONFLICT (tenant_id) DO UPDATE SET public_enabled = true`
  }
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: 'dev-user', plan: 'business', name: 'attdo-space' })).id
  page = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'attdo-page' })).id
  referrer = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'attdo-referrer' })).id
  hiddenReferrer = (await createPage(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user', title: 'attdo-hidden' })).id

  published = await upload('published.pdf')
  draftOnly = await upload('draft-only.pdf')
  panelOnly = await upload('panel-only.pdf')
  crossRef = await upload('cross-ref.pdf')
  hiddenRef = await upload('hidden-ref.pdf')

  await publishBody(page, `# Page\n\n${ref(published)}\n`)
  // The draft moves on after the publish and references draftOnly. Only the draft knows it.
  await admin`UPDATE pages SET ydoc = ${ydoc(`# Page\n\n${ref(published)}\n\n${ref(draftOnly)}\n`)} WHERE id = ${page}`
  await publishBody(referrer, `# Referrer\n\n${ref(crossRef)}\n`)
  await publishBody(hiddenReferrer, `# Hidden\n\n${ref(hiddenRef)}\n`)
  await setPagePrivate(db, fgaClient, driver, mkArgs(hiddenReferrer))
  await setPagePublic(db, fgaClient, driver, mkArgs(page))
  await setPagePublic(db, fgaClient, driver, mkArgs(referrer))

  grants.push(
    { user: VIEWER, relation: 'viewer', object: `space:${spaceId}` },
    { user: EDITOR, relation: 'editor_member', object: `space:${spaceId}` },
    { user: VIEW_LINK, relation: 'view_direct', object: `page:${page}` },
    { user: VIEW_LINK, relation: 'view_direct', object: `page:${referrer}` },
    { user: EDIT_LINK, relation: 'edit_direct', object: `page:${page}` },
  )
  await writeTuples(fgaClient, grants)
  app = await buildApp(); await app.ready()
}, 180_000)

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, grants).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: pt.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await admin`DELETE FROM tenant_settings WHERE tenant_id IN (${pt.id}, ${other.id})`.catch(() => {})
  await other.dispose()
  await pt.dispose()
  await db.release(); await pool.end(); await admin.end()
}, 180_000)

const readers = () => [
  { name: 'space viewer', subject: VIEWER, context: undefined },
  { name: 'view-link guest', subject: VIEW_LINK, context: now() },
  { name: 'anonymous', subject: 'user:anonymous', context: undefined },
]
const editors = () => [
  { name: 'workspace admin', subject: 'user:dev-user', context: undefined },
  { name: 'space editor', subject: EDITOR, context: undefined },
  { name: 'edit-link guest', subject: EDIT_LINK, context: now() },
]

describe('a reader who cannot edit the page', () => {
  it('lists only the attachments the published body references', async () => {
    const ids = (await listAttachments(db, fgaClient, { pageId: page, userId: VIEWER.slice(5) })).map((a) => a.id)
    expect(ids).toEqual([published])
  })

  it('gets a draft-only or unreferenced attachment by id as a 404, by download and inline', async () => {
    for (const r of readers()) {
      for (const id of [draftOnly, panelOnly, hiddenRef]) {
        await expect(downloadAttachment(db, storage, fgaClient, { id, subject: r.subject, context: r.context }), `${r.name} download`).rejects.toMatchObject(notFound)
        await expect(inlineAttachment(db, storage, fgaClient, { id, subject: r.subject, context: r.context }), `${r.name} inline`).rejects.toMatchObject(notFound)
      }
    }
  })

  it('still gets the published attachment and one another viewable published page references', async () => {
    for (const r of readers()) {
      for (const id of [published, crossRef]) {
        const d = await downloadAttachment(db, storage, fgaClient, { id, subject: r.subject, context: r.context })
        expect(d.downloadUrl, r.name).toMatch(/^http/)
        const i = await inlineAttachment(db, storage, fgaClient, { id, subject: r.subject, context: r.context })
        expect(i.contentType, r.name).toBe('application/pdf')
      }
    }
  })

  it('sees a draft attachment once a publish references it', async () => {
    const late = await upload('late.pdf')
    await expect(downloadAttachment(db, storage, fgaClient, { id: late, subject: VIEWER })).rejects.toMatchObject(notFound)
    await publishBody(page, `# Page\n\n${ref(published)}\n\n${ref(late)}\n`)
    try {
      expect((await listAttachments(db, fgaClient, { pageId: page, userId: VIEWER.slice(5) })).map((a) => a.id)).toContain(late)
      expect((await downloadAttachment(db, storage, fgaClient, { id: late, subject: VIEWER })).downloadUrl).toMatch(/^http/)
    } finally {
      // Back to the fixture's published body, so the other tests see what they assume.
      await publishBody(page, `# Page\n\n${ref(published)}\n`)
    }
    // Removed from the published body: hidden again.
    await expect(downloadAttachment(db, storage, fgaClient, { id: late, subject: VIEWER })).rejects.toMatchObject(notFound)
  })
})

describe('an editor of the page', () => {
  it('lists every attachment, draft-only and unreferenced included', async () => {
    for (const userId of ['dev-user', EDITOR.slice(5)]) {
      const ids = (await listAttachments(db, fgaClient, { pageId: page, userId })).map((a) => a.id)
      expect(ids).toEqual(expect.arrayContaining([published, draftOnly, panelOnly, crossRef, hiddenRef]))
    }
  })

  it('downloads a draft-only attachment', async () => {
    for (const r of editors()) {
      const d = await downloadAttachment(db, storage, fgaClient, { id: draftOnly, subject: r.subject, context: r.context })
      expect(d.downloadUrl, r.name).toMatch(/^http/)
    }
  })

  it('without manage gets the delete refused as a 404, which the panel must not offer', async () => {
    await expect(deleteAttachment(db, fgaClient, { id: draftOnly, userId: EDITOR.slice(5) })).rejects.toMatchObject(notFound)
  })
})

describe('the public routes', () => {
  const host = () => `${pt.slug}.localhost`
  it('serve the published attachment to the anonymous reader', async () => {
    const res = await app.inject({ method: 'GET', url: `/public/attachments/${published}/download`, headers: { host: host() } })
    expect(res.statusCode).toBe(200)
    const inline = await app.inject({ method: 'GET', url: `/public/attachments/${published}/inline`, headers: { host: host() } })
    expect(inline.statusCode).toBe(200)
  })

  it('answer a draft-only attachment of a public page with the same 404 as a missing one', async () => {
    const missing = await app.inject({ method: 'GET', url: '/public/attachments/00000000-0000-4000-8000-000000000000/download', headers: { host: host() } })
    for (const id of [draftOnly, panelOnly]) {
      for (const kind of ['download', 'inline']) {
        const res = await app.inject({ method: 'GET', url: `/public/attachments/${id}/${kind}`, headers: { host: host() } })
        expect(res.statusCode, `${id} ${kind}`).toBe(404)
        expect(res.body).toBe(missing.body)
      }
    }
  })

  it('answer another tenant asking for this tenant\'s attachment with a 404', async () => {
    for (const id of [published, draftOnly]) {
      const res = await app.inject({ method: 'GET', url: `/public/attachments/${id}/download`, headers: { host: `${other.slug}.localhost` } })
      expect(res.statusCode).toBe(404)
    }
  })
})

describe('bodyReferencesAttachment', () => {
  it('matches the shapes the editor writes and never a longer id that starts with this one', () => {
    expect(bodyReferencesAttachment('![a](wks-attachment:abc)', 'abc')).toBe(true)
    expect(bodyReferencesAttachment('[a](wks-attachment:abc?w=200)', 'abc')).toBe(true)
    expect(bodyReferencesAttachment('wks-attachment:abc', 'abc')).toBe(true)
    expect(bodyReferencesAttachment('[a](wks-attachment:abcd)', 'abc')).toBe(false)
    expect(bodyReferencesAttachment('[a](wks-attachment:abc-2) [b](wks-attachment:abc)', 'abc')).toBe(true)
    expect(bodyReferencesAttachment('[a](wks-attachment:abc_2)', 'abc')).toBe(false)
    expect(bodyReferencesAttachment('no reference', 'abc')).toBe(false)
  })
})
