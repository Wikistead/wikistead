import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, getBacklinks } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)

let tenant: Tenant
let db: TenantDb
let spaceId: string
const ids: string[] = []
let target!: string
let linker!: string   // links via /p/<target>
let embedder!: string // references via :::embed-page
let hidden!: string   // links to target but the viewer can't see this page
let unrelated!: string

async function mkPage(title: string, md: string | null): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title })
  ids.push(p.id)
  if (md !== null) await adminPool`UPDATE pages SET published_md = ${md}, published_at = now() WHERE id = ${p.id}`
  return p.id
}

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'backlinks-space' })
  spaceId = space.id
  target = await mkPage('Target', 'target body')
  linker = await mkPage('Linker', `see [the target](/p/${target}) for details`)
  embedder = await mkPage('Embedder', `intro\n\n:::embed-page\n${target}\n:::\n\nmore`)
  hidden = await mkPage('Hidden', `secretly links [x](/p/${target})`)
  unrelated = await mkPage('Unrelated', 'mentions nothing relevant')
}, 60_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await adminPool.end()
}, 60_000)

describe('getBacklinks', () => {
  it('finds pages linking via /p/<id> and :::embed-page, not unrelated pages', async () => {
    const links = await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })
    const foundIds = links.map((l) => l.id).sort()
    expect(foundIds).toContain(linker)
    expect(foundIds).toContain(embedder)
    expect(foundIds).not.toContain(unrelated)
    expect(links.find((l) => l.id === linker)?.title).toBe('Linker')
  })

  it('does not return the target itself', async () => {
    const links = await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })
    expect(links.map((l) => l.id)).not.toContain(target)
  })

  it('ignores a bare substring mention of the id', async () => {
    const noise = await mkPage('Noise', `the string ${target} appears mid-sentence but is not a link`)
    const links = await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })
    expect(links.map((l) => l.id)).not.toContain(noise)
  })

  it('returns every source the creator can view, including their own private one', async () => {
    // Hiding sources the caller cannot view is covered in private-sharelink.test.ts.
    const asCreator = await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })
    expect(asCreator.map((l) => l.id)).toContain(hidden)
    expect(asCreator.map((l) => l.id)).toContain(linker)
  })

  // The `:::backlinks` macro accepts any target id, so a target the caller cannot view and a missing
  // one both return 404, which keeps the page's existence hidden.
  it('returns 404 for a target the caller cannot view', async () => {
    // `other-member` has no grant in this space.
    await expect(getBacklinks(db, fgaClient, { pageId: target, subject: 'user:other-member' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('returns the same 404 for a nonexistent target', async () => {
    await expect(getBacklinks(db, fgaClient, { pageId: 'no-such-page-id', subject: 'user:dev-user' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })
})
