// Frontmatter tags and the `:::tagged` / `:::children` lists. The host page needs view (404 otherwise).
// Every result is checked with FGA and omitted from list and count if hidden. Only published pages are
// listed. Live lists are for members (guests get 401 and see a baked anonymous snapshot). page_tags is
// only a candidate set. Real Postgres and OpenFGA.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { parseFrontmatterBlock } from '@wikistead/macro-render'
import { LogicalSearchDriver } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import {
  createPage, deletePage, getPublished, getListResults, parseTaggedBody,
  extractFrontmatterTags, syncPageTags, resolveAnonymousListSnapshot, bakeListSnapshot,
  substituteListSnapshots, type ListSnapshot,
} from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)

let tenant: Tenant
let db: TenantDb
let spaceId: string
const ids: string[] = []
let parent!: string
let childPub1!: string
let childPub2!: string
let childDraft!: string // an unpublished child
let hub!: string        // the page hosting the :::tagged directive
let recipeA!: string    // published, tagged "Recipes"
let recipeB!: string    // published, tagged "recipes" (same tag, other casing)
let recipeDraft!: string // tagged in its draft but never published, so not in page_tags

// Creates a page. With `md`, it marks it published and syncs its tags as the publish transaction would.
async function mkPage(title: string, md: string | null, parentId?: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
  ids.push(p.id)
  if (md !== null) {
    await adminPool`UPDATE pages SET published_md = ${md}, published_at = now() WHERE id = ${p.id}`
    await db.tx(async (tx) => syncPageTags(tx, tenant.id, p.id, md))
  }
  return p.id
}

const fm = (tags: string) => `---\ntags: ${tags}\n---\n\nbody\n`

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'tagged-space' })
  spaceId = space.id
  parent = await mkPage('Parent', 'parent body')
  childPub1 = await mkPage('Child One', 'c1', parent)
  childPub2 = await mkPage('Child Two', 'c2', parent)
  childDraft = await mkPage('Child Draft', null, parent) // never published
  hub = await mkPage('Recipe Hub', 'hub body')
  recipeA = await mkPage('Carbonara', fm('[Recipes, dinner]'))
  recipeB = await mkPage('Miso Soup', fm('[recipes]'))
  recipeDraft = await mkPage('Draft Stew', null) // draft: its tags are not projected
}, 60_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await adminPool.end()
}, 60_000)

describe('frontmatter parsing', () => {
  it('parses the leading fence bounds and inner text', () => {
    const b = parseFrontmatterBlock('---\ntags: [a]\n---\nbody')
    expect(b).not.toBeNull()
    expect(b!.from).toBe(0)
    expect(b!.inner).toBe('tags: [a]')
    expect('---\ntags: [a]\n---\nbody'.slice(b!.from, b!.to)).toBe('---\ntags: [a]\n---')
  })

  it('only treats a fence at the start as frontmatter', () => {
    expect(parseFrontmatterBlock('intro\n---\ntags: [a]\n---\n')).toBeNull()
  })

  it('an unterminated fence is not frontmatter (a lone --- is a thematic break)', () => {
    expect(parseFrontmatterBlock('---\ntags: [a]\nbody')).toBeNull()
  })

  it('extracts inline-array, dash-list and scalar tags without quotes', () => {
    expect(extractFrontmatterTags('---\ntags: [a, "b c", \'d\']\n---\n')).toEqual([
      { tag: 'a', display: 'a' }, { tag: 'b c', display: 'b c' }, { tag: 'd', display: 'd' },
    ])
    expect(extractFrontmatterTags('---\ntags:\n  - one\n  - two\n---\n')).toEqual([
      { tag: 'one', display: 'one' }, { tag: 'two', display: 'two' },
    ])
    expect(extractFrontmatterTags('---\ntags: solo\n---\n')).toEqual([{ tag: 'solo', display: 'solo' }])
  })

  it('matches tags case-insensitively and keeps the first casing for display', () => {
    expect(extractFrontmatterTags('---\ntags: [Recipes, recipes, RECIPES]\n---\n')).toEqual([
      { tag: 'recipes', display: 'Recipes' },
    ])
  })

  it('returns no tags for missing or invalid frontmatter', () => {
    expect(extractFrontmatterTags('# just a doc')).toEqual([])
    expect(extractFrontmatterTags('---\ntitle: x\n---\n')).toEqual([])
    expect(extractFrontmatterTags('---\ntags: []\n---\n')).toEqual([])
  })

  it('parseTaggedBody returns the first non-empty line lowercased, or null', () => {
    expect(parseTaggedBody('\n  Recipes  \n')).toBe('recipes')
    expect(parseTaggedBody('')).toBeNull()
  })
})

describe('getListResults tagged', () => {
  it('lists published pages with the tag, case-insensitively', async () => {
    const rows = await getListResults(db, fgaClient, { pageId: hub, name: 'tagged', body: 'RECIPES', subject: 'user:dev-user' })
    const found = rows.map((r) => r.id)
    expect(found).toContain(recipeA)
    expect(found).toContain(recipeB)
    expect(found).not.toContain(recipeDraft) // drafts are absent until published
    expect(rows.find((r) => r.id === recipeA)?.title).toBe('Carbonara')
  })

  it('excludes the host page', async () => {
    const rows = await getListResults(db, fgaClient, { pageId: recipeA, name: 'tagged', body: 'recipes', subject: 'user:dev-user' })
    expect(rows.map((r) => r.id)).not.toContain(recipeA)
    expect(rows.map((r) => r.id)).toContain(recipeB)
  })

  it('returns 404 when the host page is not viewable', async () => {
    await expect(getListResults(db, fgaClient, { pageId: hub, name: 'tagged', body: 'recipes', subject: 'user:other-member' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('omits unviewable tagged pages from the list and count', async () => {
    // Grant limited-t view on the hub + recipeA only, so recipeB (same tag) stays unviewable.
    const grants = [
      { user: 'user:limited-t', relation: 'view_direct', object: `page:${hub}` },
      { user: 'user:limited-t', relation: 'view_direct', object: `page:${recipeA}` },
    ]
    await writeTuples(fgaClient, grants)
    try {
      const rows = await getListResults(db, fgaClient, { pageId: hub, name: 'tagged', body: 'recipes', subject: 'user:limited-t' })
      const found = rows.map((r) => r.id)
      expect(found).toContain(recipeA)
      expect(found).not.toContain(recipeB) // absent, and the count is 1
      expect(rows.map((r) => r.title)).not.toContain('Miso Soup')
    } finally {
      await deleteTuples(fgaClient, grants).catch(() => {})
    }
  })

  it('an empty/blank tag body yields an empty list (never an error)', async () => {
    expect(await getListResults(db, fgaClient, { pageId: hub, name: 'tagged', body: '  \n ', subject: 'user:dev-user' })).toEqual([])
  })

  it('removes tag rows on unpublish', async () => {
    const tmp = await mkPage('Tmp Tagged', fm('[tmporary]'))
    expect((await getListResults(db, fgaClient, { pageId: hub, name: 'tagged', body: 'tmporary', subject: 'user:dev-user' })).map((r) => r.id)).toContain(tmp)
    await db.tx(async (tx) => syncPageTags(tx, tenant.id, tmp, null))
    expect(await getListResults(db, fgaClient, { pageId: hub, name: 'tagged', body: 'tmporary', subject: 'user:dev-user' })).toEqual([])
  })
})

describe('getListResults children', () => {
  let grandUnderC1!: string  // published grandchild (parent > childPub1 > grandUnderC1)
  let grandUnderC2!: string  // published grandchild (parent > childPub2 > grandUnderC2), for re-rooting
  let underDraft!: string    // published child of the unpublished childDraft

  beforeAll(async () => {
    grandUnderC1 = await mkPage('Grand One', 'g1', childPub1)
    grandUnderC2 = await mkPage('Grand Two', 'g2', childPub2)
    underDraft = await mkPage('Under Draft', 'ud', childDraft)
  }, 60_000)

  it('returns descendants in pre-order with depth', async () => {
    const rows = await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:dev-user' })
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.get(childPub1)?.depth).toBe(0)
    expect(byId.get(childPub2)?.depth).toBe(0)
    expect(byId.get(grandUnderC1)?.depth).toBe(1) // grandchildren are listed, nested
    expect(byId.get(grandUnderC2)?.depth).toBe(1)
    // pre-order: a grandchild follows its parent
    const order = rows.map((r) => r.id)
    expect(order.indexOf(grandUnderC1)).toBeGreaterThan(order.indexOf(childPub1))
    expect(order.indexOf(grandUnderC1)).toBeLessThan(order.indexOf(childPub2))
  })

  it('hides an unpublished intermediate and moves its published children up', async () => {
    const rows = await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:dev-user' })
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.has(childDraft)).toBe(false)          // draft: absent
    expect(byId.get(underDraft)?.depth).toBe(0)       // its published child surfaces, re-rooted to the top level
  })

  it('returns the same 404 for an unviewable parent and a missing one', async () => {
    await expect(getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:other-member' }))
      .rejects.toMatchObject({ statusCode: 404 })
    await expect(getListResults(db, fgaClient, { pageId: 'no-such-page', name: 'children', body: '', subject: 'user:dev-user' }))
      .rejects.toMatchObject({ statusCode: 404 })
  })

  it('omits unviewable pages at every depth', async () => {
    const grants = [
      { user: 'user:member-b', relation: 'view_direct', object: `page:${parent}` },
      { user: 'user:member-b', relation: 'restricted', object: `page:${childPub2}` },
      { user: 'user:member-b', relation: 'restricted', object: `page:${grandUnderC1}` },
      { user: 'user:member-b', relation: 'restricted', object: `page:${grandUnderC2}` },
      { user: 'user:*', relation: 'published', object: `page:${childPub1}` },
      { user: 'user:*', relation: 'published', object: `page:${childPub2}` },
      { user: 'user:*', relation: 'published', object: `page:${grandUnderC1}` },
      { user: 'user:*', relation: 'published', object: `page:${grandUnderC2}` },
    ]
    await writeTuples(fgaClient, grants)
    try {
      const rows = await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:member-b' })
      const found = rows.map((r) => r.id)
      expect(found).toContain(childPub1)
      expect(found).not.toContain(childPub2)     // unviewable child: absent
      expect(found).not.toContain(grandUnderC1)  // unviewable grandchild: absent
      expect(found).not.toContain(grandUnderC2)
      expect(rows.map((r) => r.title)).not.toContain('Child Two')
    } finally {
      await deleteTuples(fgaClient, grants).catch(() => {})
    }
  })

  it('hides an unviewable intermediate and moves its viewable children up', async () => {
    const grants = [
      { user: 'user:member-b', relation: 'view_direct', object: `page:${parent}` },
      { user: 'user:member-b', relation: 'restricted', object: `page:${childPub2}` }, // the intermediate is hidden,
      { user: 'user:*', relation: 'published', object: `page:${childPub1}` },
      { user: 'user:*', relation: 'published', object: `page:${childPub2}` },
      { user: 'user:*', relation: 'published', object: `page:${grandUnderC1}` },
      { user: 'user:*', relation: 'published', object: `page:${grandUnderC2}` },
      { user: 'user:member-b', relation: 'view_direct', object: `page:${grandUnderC2}` }, // but its child is granted
    ]
    await writeTuples(fgaClient, grants)
    try {
      const rows = await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:member-b' })
      const byId = new Map(rows.map((r) => [r.id, r]))
      expect(byId.has(childPub2)).toBe(false)         // the hidden intermediate is absent
      expect(byId.get(grandUnderC2)?.depth).toBe(0)   // its viewable child re-roots to the dropped node's level
    } finally {
      await deleteTuples(fgaClient, grants).catch(() => {})
    }
  })

  it('cannot place another tenant\'s page in this tree', async () => {
    // The FK and RLS should refuse a cross-tenant parent_id. If the insert succeeds, the RLS-scoped
    // recursive CTE must still not see the row. Either outcome passes.
    let inserted: string | null = null
    try {
      const [row] = await adminPool<{ id: string }[]>`
        INSERT INTO pages (tenant_id, space_id, title, parent_id, published_md, published_at)
        VALUES ('tenant_acme', (SELECT id FROM spaces WHERE tenant_id = 'tenant_acme' LIMIT 1), 'Acme Intruder', ${parent}, 'x', now())
        RETURNING id
      `
      inserted = row?.id ?? null
    } catch {
      return // the constraint refused the cross-tenant parent
    }
    try {
      const rows = await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:dev-user' })
      expect(rows.map((r) => r.id)).not.toContain(inserted)
      expect(rows.map((r) => r.title)).not.toContain('Acme Intruder')
    } finally {
      if (inserted) await adminPool`DELETE FROM pages WHERE id = ${inserted}`.catch(() => {})
    }
  })
})

// The public snapshot resolves as `user:anonymous`, so member-only pages must not appear in it.
describe('resolveAnonymousListSnapshot + bake/substitute', () => {
  let pubHub!: string
  let pubTagged!: string
  let memberOnlyTagged!: string
  const anonGrants: { user: string; relation: string; object: string }[] = []

  beforeAll(async () => {
    pubHub = await mkPage('Public Hub', 'hub')
    pubTagged = await mkPage('Public Tagged', fm('[shared]'))
    memberOnlyTagged = await mkPage('Secret Tagged', fm('[shared]'))
    // The hub and the public tagged page are public, and memberOnlyTagged is not.
    anonGrants.push(
      { user: 'user:*', relation: 'view_base', object: `page:${pubHub}` },
      { user: 'user:*', relation: 'view_base', object: `page:${pubTagged}` },
    )
    await writeTuples(fgaClient, anonGrants)
  }, 60_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, anonGrants).catch(() => {})
  }, 60_000)

  it('includes only public pages in the snapshot', async () => {
    const rows = await resolveAnonymousListSnapshot(db, fgaClient, { pageId: pubHub, name: 'tagged', body: 'shared' })
    const found = rows.map((r) => r.id)
    expect(found).toContain(pubTagged)
    expect(found).not.toContain(memberOnlyTagged)
    expect(rows.map((r) => r.title)).not.toContain('Secret Tagged')
  })

  it('returns an empty snapshot for a non-public host', async () => {
    const rows = await resolveAnonymousListSnapshot(db, fgaClient, { pageId: hub, name: 'tagged', body: 'shared' })
    expect(rows).toEqual([])
  })

  it('builds the anonymous children tree without member-only pages', async () => {
    // pubHub > secretMid (member-only) > pubGrand (public): pubGrand appears at depth 0, secretMid not at all.
    const secretMid = await mkPage('Secret Mid', 'sm', pubHub)
    const pubGrand = await mkPage('Public Grand', 'pg', secretMid)
    const g = [{ user: 'user:*', relation: 'view_base', object: `page:${pubGrand}` }]
    await writeTuples(fgaClient, g)
    try {
      const rows = await resolveAnonymousListSnapshot(db, fgaClient, { pageId: pubHub, name: 'children', body: '' })
      const byId = new Map(rows.map((r) => [r.id, r]))
      expect(byId.has(secretMid)).toBe(false) // member-only page: absent at any depth
      expect(rows.map((r) => r.title)).not.toContain('Secret Mid')
      expect(byId.get(pubGrand)?.depth).toBe(0) // moved up to the nearest visible ancestor
    } finally {
      await deleteTuples(fgaClient, g).catch(() => {})
    }
  })

  it('replaces `:::tagged` with a static list of public pages', async () => {
    const md = `# Hub\n\n:::tagged\nshared\n:::\n\ntail`
    const snapshot = await bakeListSnapshot(db, fgaClient, { pageId: pubHub, md })
    expect(snapshot.blocks).toHaveLength(1)
    expect(snapshot.blocks[0]!.results.map((r) => r.id)).toContain(pubTagged)
    expect(snapshot.blocks[0]!.results.map((r) => r.id)).not.toContain(memberOnlyTagged)

    const out = substituteListSnapshots(md, snapshot)
    expect(out).not.toContain(':::tagged') // no live directive on the public page
    expect(out).toContain(`(/p/${pubTagged})`)
    expect(out).not.toContain(`/p/${memberOnlyTagged}`)
    expect(out).not.toContain('Secret Tagged')
  })
})

// substituteListSnapshots / renderListSnapshot (pure). A missing or mismatched snapshot renders nothing
// instead of leaving a live directive on the anonymous page.
describe('substituteListSnapshots (pure)', () => {
  const snap = (blocks: { spec: string; results: { id: string; title: string }[] }[]): ListSnapshot => ({ v: 1, blocks })

  it('replaces `:::tagged` and `:::children` blocks with their lists, in document order', () => {
    const md = `a\n\n:::tagged\nrecipes\n:::\n\nb\n\n:::children\n:::\n`
    const out = substituteListSnapshots(md, snap([
      { spec: 'tagged recipes', results: [{ id: 'p1', title: 'One' }] },
      { spec: 'children', results: [{ id: 'p2', title: 'Two' }, { id: 'p3', title: 'Three' }] },
    ]))
    expect(out).toBe(`a\n\n- [One](/p/p1)\n\nb\n\n- [Two](/p/p2)\n- [Three](/p/p3)\n`)
  })

  it('renders nothing for an empty result', () => {
    const out = substituteListSnapshots(`x\n:::tagged\nrecipes\n:::\ny`, snap([{ spec: 'tagged recipes', results: [] }]))
    expect(out).toBe(`x\n\ny`)
  })

  it('removes every list block when the snapshot is missing', () => {
    expect(substituteListSnapshots(`:::tagged\nrecipes\n:::`, null)).toBe('')
    expect(substituteListSnapshots(`:::children\n:::`, undefined)).toBe('')
  })

  it('removes unmatched blocks when the snapshot count differs', () => {
    const md = `:::tagged\na\n:::\n:::children\n:::`
    const out = substituteListSnapshots(md, snap([{ spec: 'tagged a', results: [{ id: 'p1', title: 'One' }] }]))
    expect(out).toContain('- [One](/p/p1)')
    expect(out).not.toContain(':::children')
  })

  it('renders depth as a nested list (two spaces per level)', () => {
    const out = substituteListSnapshots(`:::children\n:::`, snap([
      { spec: 'children', results: [{ id: 'p1', title: 'Top' }, { id: 'p2', title: 'Kid', depth: 1 } as { id: string; title: string }, { id: 'p3', title: 'Top2' }] },
    ]))
    expect(out).toBe('- [Top](/p/p1)\n  - [Kid](/p/p2)\n- [Top2](/p/p3)')
  })

  it('escapes Markdown link characters in titles', () => {
    const out = substituteListSnapshots(`:::children\n:::`, snap([{ spec: 'children', results: [{ id: 'p1', title: 'a] (x) [b\\c' }] }]))
    expect(out).toBe('- [a\\] (x) \\[b\\\\c](/p/p1)')
  })

  it('leaves markdown with no list blocks untouched', () => {
    const md = `# title\n\n:::note\nhi\n:::\n`
    expect(substituteListSnapshots(md, null)).toBe(md)
  })
})

// getPublished substitutes the snapshot for guests (share links) but leaves directives for members, who
// resolve them through the /list route.
describe('getPublished guest vs member list directives', () => {
  let gHub!: string
  let gTagged!: string
  let guestDoc!: string
  const grants: { user: string; relation: string; object: string }[] = []

  beforeAll(async () => {
    gHub = await mkPage('G Hub', 'hub')
    gTagged = await mkPage('G Tagged', fm('[gshared]'))
    guestDoc = await mkPage('Guest Doc', null)
    const md = `# Guest Doc\n\n:::tagged\ngshared\n:::\n`
    grants.push(
      { user: 'user:*', relation: 'view_base', object: `page:${guestDoc}` }, // anonymous can view the host
      { user: 'user:*', relation: 'view_base', object: `page:${gTagged}` },
      { user: 'user:member-g', relation: 'view_direct', object: `page:${guestDoc}` },
      { user: 'share_link:tlink-g', relation: 'view_direct', object: `page:${guestDoc}` },
    )
    await writeTuples(fgaClient, grants)
    const snap = await bakeListSnapshot(db, fgaClient, { pageId: guestDoc, md })
    await adminPool`UPDATE pages SET published_md = ${md}, published_at = now(), published_query_snapshot = ${JSON.stringify(snap)}::jsonb WHERE id = ${guestDoc}`
  }, 60_000)

  afterAll(async () => {
    await deleteTuples(fgaClient, grants).catch(() => {})
  }, 60_000)

  it('gives members the literal `:::tagged`', async () => {
    const r = await getPublished(db, fgaClient, { pageId: guestDoc, subject: 'user:member-g' })
    expect(r.publishedMd).toContain(':::tagged')
  })

  it('gives guests the static list of public pages', async () => {
    const r = await getPublished(db, fgaClient, { pageId: guestDoc, subject: 'share_link:tlink-g' })
    expect(r.publishedMd).not.toContain(':::tagged')
    expect(r.publishedMd).toContain(`(/p/${gTagged})`)
  })
})

describe('GET /pages/:id/list route (members only)', () => {
  let app: FastifyInstance
  let guestTok: string
  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    guestTok = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: 'tenant_dev', shareLinkId: 'demo_view_perm', resource: { type: 'page', id: 'demo' }, capability: 'view' })
  }, 30_000)
  afterAll(async () => { await app.close() }, 30_000)

  it('returns a list to members and [] for an unknown directive', async () => {
    const ok = await app.inject({ method: 'GET', url: '/pages/demo/list?name=children', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
    expect(ok.statusCode).toBe(200)
    expect(Array.isArray(ok.json())).toBe(true)
    const unknown = await app.inject({ method: 'GET', url: '/pages/demo/list?name=evil', headers: { host: 'dev.localhost', authorization: 'Bearer dev-token' } })
    expect(unknown.statusCode).toBe(200)
    expect(unknown.json()).toEqual([])
  })

  it('rejects a share-link (guest) token', async () => {
    const res = await app.inject({ method: 'GET', url: '/pages/demo/list?name=tagged&body=x', headers: { host: 'dev.localhost', authorization: `Bearer ${guestTok}` } })
    expect(res.statusCode).toBeGreaterThanOrEqual(401)
    expect(res.statusCode).toBeLessThan(500)
    expect(res.statusCode).not.toBe(200)
  })
})
