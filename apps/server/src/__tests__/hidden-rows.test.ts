// Listing and single-page routes must not reveal a hidden page's id, title or files to a member who sees
// a sibling in the same space.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { unzipSync, strFromU8 } from 'fflate'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { createSpace } from '../routes/spaces.js'
import { createPage, publishPage, setPagePrivate, trashPage, listSpaceTrash } from '../routes/pages.js'
import { getAttachmentsTool } from '../mcp/files.js'
import { setEmbedderForTests, type Embedder } from '../embeddings/embedder.js'
import { encodeVector } from '../embeddings/passage.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'business', isolation: 'logical' }) as Tenant
const OWNER = 'dev-user'
const MEMBER = 'hidden-rows-member'
const MANAGER = 'hidden-rows-manager'

let pt: PrivateTenant, db: TenantDb, app: FastifyInstance
let spaceId: string
let visible: string, privatePage: string, restricted: string, draft: string
let memberHeaders: { host: string; cookie: string }
const tuples: { user: string; relation: string; object: string }[] = []

const HIDDEN_TITLES = ['Hidden Rows Private', 'Hidden Rows Restricted', 'Hidden Rows Draft']
const HIDDEN_FILES = ['private-file.txt', 'restricted-file.txt', 'draft-file.txt']
const hiddenIds = () => [privatePage, restricted, draft]

function expectNoHidden(text: string, what: string) {
  for (const id of hiddenIds()) expect(text, `${what}: hidden id`).not.toContain(id)
  for (const t of HIDDEN_TITLES) expect(text, `${what}: hidden title`).not.toContain(t)
}

async function mk(title: string, publish: boolean): Promise<string> {
  const p = await createPage(db, fgaClient, app.searchDriver, { tenantId: pt.id, spaceId, userId: OWNER, title })
  if (publish) await publishPage(db, fgaClient, app.searchDriver, app.storageDriver, { pageId: p.id, subject: `user:${OWNER}`, createdBy: `user:${OWNER}` })
  return p.id
}

async function seatMember(sub: string) {
  await admin`INSERT INTO members (tenant_id, sub, email, display_name, role) VALUES (${pt.id}, ${sub}, ${`${sub}@t.test`}, ${sub}, 'member')
              ON CONFLICT (tenant_id, sub) DO NOTHING`
}

beforeAll(async () => {
  pt = await privateTenant(admin, 'hiddenrows')
  db = await acquireTenantDb(asTenant(pt.id))
  app = await buildApp(); await app.ready()
  spaceId = (await createSpace(db, fgaClient, { tenantId: pt.id, userId: OWNER, plan: 'business', name: 'hidden-rows-space' })).id

  visible = await mk('Hidden Rows Visible', true)
  privatePage = await mk('Hidden Rows Private', true)
  restricted = await mk('Hidden Rows Restricted', true)
  draft = await mk('Hidden Rows Draft', false) // never published: the creator's own draft
  await setPagePrivate(db, fgaClient, app.searchDriver, { pageId: privatePage, tenantId: pt.id, userId: OWNER, plan: 'business' })

  await seatMember(MEMBER)
  await seatMember(MANAGER)
  tuples.push(
    { user: `user:${MEMBER}`, relation: 'member', object: `tenant:${pt.id}` },
    { user: `user:${MEMBER}`, relation: 'editor_member', object: `space:${spaceId}` },
    { user: `user:${MEMBER}`, relation: 'restricted', object: `page:${restricted}` },
    { user: `user:${MANAGER}`, relation: 'member', object: `tenant:${pt.id}` },
    { user: `user:${MANAGER}`, relation: 'manager', object: `space:${spaceId}` },
    { user: `user:${MANAGER}`, relation: 'restricted', object: `page:${restricted}` },
  )
  await writeTuples(fgaClient, tuples)
  memberHeaders = { host: `${pt.slug}.localhost`, cookie: `${SESSION_COOKIE}=${await createSession(app.valkey, { tenantId: pt.id, sub: MEMBER })}` }

  // A file on every page, and links from the visible page to each hidden one (the graph's candidate edges).
  const files: [string, string][] = [[visible, 'visible-file.txt'], [privatePage, HIDDEN_FILES[0]!], [restricted, HIDDEN_FILES[1]!], [draft, HIDDEN_FILES[2]!]]
  for (const [pageId, name] of files) {
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status)
                VALUES (${pt.id}, ${pageId}, ${name}, 'text/plain', ${`hidden-rows/${name}`}, 'confirmed')`
  }
  for (const to of hiddenIds()) {
    await admin`INSERT INTO page_links (tenant_id, from_page_id, to_page_id, type) VALUES (${pt.id}, ${visible}, ${to}, 'link') ON CONFLICT DO NOTHING`
  }
}, 120_000)

afterAll(async () => {
  setEmbedderForTests(undefined)
  await app.close()
  await deleteTuples(fgaClient, tuples).catch(() => {})
  await pt.dispose()
  await db.release(); await pool.end(); await admin.end()
}, 120_000)

describe('the member\'s view of the fixture', () => {
  it('sees the visible page and none of the hidden ones', async () => {
    for (const [id, want] of [[visible, 200], [privatePage, 404], [restricted, 404], [draft, 404]] as const) {
      const r = await app.inject({ method: 'GET', url: `/pages/${id}`, headers: memberHeaders })
      expect(r.statusCode, id).toBe(want)
    }
  })
})

describe('page attachments', () => {
  it('lists the visible page\'s files and answers every hidden page with the same 404', async () => {
    const ok = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/pages/${visible}/attachments`, headers: memberHeaders })
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toContain('visible-file.txt')
    for (const f of HIDDEN_FILES) expect(ok.body).not.toContain(f)
    const bodies = new Set<string>()
    for (const id of hiddenIds()) {
      const r = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/pages/${id}/attachments`, headers: memberHeaders })
      expect(r.statusCode, id).toBe(404)
      for (const f of HIDDEN_FILES) expect(r.body).not.toContain(f)
      bodies.add(r.body.replaceAll(id, '<id>'))
    }
    expect(bodies.size, 'the three refusals are indistinguishable').toBe(1)
  })

  it('the MCP get_attachments tool refuses a hidden page the same way it refuses a missing one', async () => {
    const req = { db } as never
    const tapp = { fga: fgaClient, storageDriver: app.storageDriver } as never
    const principal = { sub: MEMBER } as never
    const listed = await getAttachmentsTool.run(req, tapp, principal, { pageId: visible })
    expect(String(listed)).toContain('visible-file.txt')
    const missing = await getAttachmentsTool.run(req, tapp, principal, { pageId: '00000000-0000-4000-8000-000000000000' }).then(String, (e: unknown) => `refused:${(e as Error).message}`)
    expect(missing).toMatch(/^refused:/)
    for (const id of hiddenIds()) {
      const out = await getAttachmentsTool.run(req, tapp, principal, { pageId: id }).then(String, (e: unknown) => `refused:${(e as Error).message}`)
      expect(out, id).toBe(missing)
      for (const f of HIDDEN_FILES) expect(out).not.toContain(f)
    }
  })
})

describe('similarity edges on the local graph', () => {
  it('joins only pages the member can view, even when every page has the same vector', async () => {
    const stub: Embedder = { model: 'hidden-rows-stub', dimensions: 4, embed: async (t: string[]) => t.map(() => [1, 0, 0, 0]) }
    setEmbedderForTests(stub)
    try {
      for (const id of [visible, ...hiddenIds()]) {
        await admin`INSERT INTO page_embeddings (tenant_id, page_id, model, content_hash, vector)
                    VALUES (${pt.id}, ${id}, 'hidden-rows-stub', 'h', ${encodeVector([1, 0, 0, 0])}) ON CONFLICT DO NOTHING`
      }
      // An owner sees the edges, so the member's empty result is due to filtering.
      const own = await app.inject({ method: 'GET', url: `/pages/${visible}/graph/similar?depth=1`, headers: pt.AUTH })
      expect(own.statusCode).toBe(200)
      expect((own.json() as { edges: unknown[] }).edges.length).toBeGreaterThan(0)

      const r = await app.inject({ method: 'GET', url: `/pages/${visible}/graph/similar?depth=1`, headers: memberHeaders })
      expect(r.statusCode).toBe(200)
      expectNoHidden(r.body, 'graph/similar')
    } finally {
      setEmbedderForTests(undefined)
    }
  })
})

describe('the first paint of the space tree', () => {
  it('carries the visible page and no hidden one', async () => {
    const r = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/pages/paint`, headers: memberHeaders })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain(visible)
    expectNoHidden(r.body, 'paint')
  })
})

describe('the space page list (member arm, real authorization store)', () => {
  it('carries the visible page and no hidden one', async () => {
    const r = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/pages`, headers: memberHeaders })
    expect(r.statusCode).toBe(200)
    expect(r.body).toContain(visible)
    expectNoHidden(r.body, 'space pages')
  })
})

describe('the whole-workspace export', () => {
  it('holds the visible page and no hidden page or file', async () => {
    const r = await app.inject({ method: 'GET', url: '/export', headers: memberHeaders })
    expect(r.statusCode).toBe(200)
    const entries = unzipSync(new Uint8Array(r.rawPayload))
    const names = Object.keys(entries)
    const everything = names.join('\n') + '\n' + names.map((n) => strFromU8(entries[n]!)).join('\n')
    expect(everything).toContain('Hidden Rows Visible')
    expectNoHidden(everything, 'export')
    for (const f of HIDDEN_FILES) expect(everything).not.toContain(f)
  })
})

describe('the space trash', () => {
  // Trash is filtered by the `trash` (restore) verb. A space manager keeps `manage` on a page that
  // restricts them, so they see it in the trash by design.
  it('shows a restricted page to a space manager who can restore it, and to no plain member', async () => {
    await trashPage(db, fgaClient, app.searchDriver, { pageId: restricted, userId: OWNER })
    const asManager = await listSpaceTrash(db, fgaClient, { spaceId, userId: MANAGER })
    expect(asManager.map((e) => e.id), 'the restricted manager still holds the restore authority').toContain(restricted)

    const r = await app.inject({ method: 'GET', url: `/spaces/${spaceId}/trash`, headers: memberHeaders })
    expect(r.statusCode).toBe(200)
    expectNoHidden(r.body, 'trash')
  })
})
