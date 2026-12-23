import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import * as Y from 'yjs'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { fgaClient, deleteObjectTuples } from '@wikistead/authz'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { LogicalStorageDriver } from '../storage/index.js'
import { createPage, publishPage, listPages, getPage, pageAncestorTitles, getBacklinks, getExcerpt } from '../routes/pages.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import type { Tenant } from '@wikistead/types'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const driver = new LogicalSearchDriver()
const storage = new LogicalStorageDriver()
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const ydoc = (t: string) => Buffer.from(Y.encodeStateAsUpdate((() => { const d = new Y.Doc(); d.getText('content').insert(0, t); return d })()))
let db!: TenantDb, spaceId!: string
const pageIds: string[] = []

async function draft(pageId: string, body: string) {
  await admin`UPDATE pages SET ydoc = ${ydoc(body)}, has_unpublished_changes = true WHERE id = ${pageId}`
}
async function mk(title: string, parentId?: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user', title, parentId })
  pageIds.push(p.id)
  return p.id
}
const publish = (pageId: string, subject = 'user:dev-user') =>
  publishPage(db, fgaClient, driver, storage, { pageId, subject, createdBy: subject })

beforeAll(async () => {
  await driver.ensureIndex()
  await storage.ensureBucket()
  await admin`INSERT INTO tenant_settings (tenant_id) VALUES (${TENANT}) ON CONFLICT (tenant_id) DO NOTHING`
  db = await acquireTenantDb(asTenant(TENANT))
  spaceId = (await createSpace(db, fgaClient, { tenantId: TENANT, userId: 'dev-user', plan: 'free', name: `icon-${Date.now().toString(36)}` })).id
}, 30_000)

afterAll(async () => {
  for (const id of pageIds) {
    await admin`DELETE FROM revisions WHERE page_id = ${id}`.catch(() => {})
    await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  }
  await deleteSpace(db, fgaClient, driver, { tenantId: TENANT, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await admin.end()
}, 60_000)

describe('page icon projection', () => {
  it('a published frontmatter icon shows in tree, page, breadcrumbs and search doc', async () => {
    const parent = await mk('Handbook')
    const child = await mk('Onboarding', parent)
    await draft(parent, '---\nicon: 📘\n---\n# Handbook\n')
    await publish(parent)
    await draft(child, '# Onboarding\n')
    await publish(child)

    const tree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(tree.find((p) => p.id === parent)?.icon).toBe('📘')
    expect(tree.find((p) => p.id === child)?.icon).toBeNull()
    expect((await getPage(db, fgaClient, { pageId: parent, userId: 'dev-user' })).icon).toBe('📘')

    const anc = await pageAncestorTitles(db, fgaClient, { spaceId, subject: 'user:dev-user', pageIds: [child] })
    expect(anc[child]).toEqual([{ id: parent, title: 'Handbook', icon: '📘' }])

    // The link hover card reads the excerpt route.
    expect((await getExcerpt(db, fgaClient, { pageId: parent, subject: 'user:dev-user' })).icon).toBe('📘')
    expect((await getExcerpt(db, fgaClient, { pageId: child, subject: 'user:dev-user' })).icon).toBeUndefined()

    const doc = await buildSearchDoc(pool, fgaClient, parent, TENANT)
    expect(doc?.icon).toBe('📘')
    // The icon stays as plain frontmatter in the Markdown.
    const [row] = await admin<[{ published_md: string }]>`SELECT published_md FROM pages WHERE id = ${parent}`
    expect(row.published_md.startsWith('---\nicon: 📘\n---\n')).toBe(true)
  })

  it('a draft icon is not shown until it is published, and a re-publish without it clears it', async () => {
    const id = await mk('Notes')
    await draft(id, '---\nicon: 🚀\n---\nbody\n')
    let tree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(tree.find((p) => p.id === id)?.icon ?? null).toBeNull()
    await publish(id)
    tree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(tree.find((p) => p.id === id)?.icon).toBe('🚀')
    await draft(id, 'body\n')
    await publish(id)
    tree = await listPages(db, fgaClient, { spaceId, subject: 'user:dev-user' })
    expect(tree.find((p) => p.id === id)?.icon).toBeNull()
  })

  it('a principal without the publish permission cannot move the icon', async () => {
    const id = await mk('Locked')
    await draft(id, '---\nicon: 🔥\n---\nbody\n')
    await expect(publish(id, 'user:not-a-member-icon')).rejects.toMatchObject({ statusCode: 403 })
    const [row] = await admin<[{ icon: string | null }]>`SELECT icon FROM pages WHERE id = ${id}`
    expect(row.icon).toBeNull()
  })

  it('a backlink row carries the icon of the linking page', async () => {
    const target = await mk('Target')
    await draft(target, 'target\n')
    await publish(target)
    const source = await mk('Source')
    await draft(source, `---\nicon: 🔗\n---\nSee [t](/p/${target})\n`)
    await publish(source)
    const links = await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })
    expect(links).toEqual([{ id: source, title: 'Source', icon: '🔗' }])
  })

  it('text in `icon:` is never projected', async () => {
    const id = await mk('Words')
    await draft(id, '---\nicon: <b>hi</b>\n---\nbody\n')
    await publish(id)
    const [row] = await admin<[{ icon: string | null }]>`SELECT icon FROM pages WHERE id = ${id}`
    expect(row.icon).toBeNull()
  })
})
