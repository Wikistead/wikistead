import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fgaClient } from '@wikistead/authz'
import { deletePage, trashPage } from '../routes/pages.js'
import { saveTemplate } from '../routes/templates.js'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string
let reader: string
let editor: string
let open: string // everyone here may read it
let closed: string // the owner's alone
const list = async (sub: string, args: Record<string, unknown> = {}) => (await f.tool(sub, 'list_pages', { spaceId: open, ...args })).text
const row = (text: string, id: string) => text.split('\n').find((l) => l.includes(`(${id})`))

beforeAll(async () => {
  f = await mcpFixture('tmcpfind')
  owner = await f.member('Owner')
  reader = await f.member('Reader')
  editor = await f.member('Editor')
  open = await f.space(owner, 'Open')
  closed = await f.space(owner, 'Closed')
  await f.grant([
    { user: `user:${reader}`, relation: 'viewer_member', object: `space:${open}` },
    { user: `user:${editor}`, relation: 'editor_member', object: `space:${open}` },
  ])
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

describe('list_pages', () => {
  it('says the state of each page and the parent, unless the parent is hidden', async () => {
    const top = await f.page(owner, open, 'Top', { published: 'x' })
    const child = await f.page(owner, open, 'Child', { published: 'x', parentId: top })
    await f.setDraft(child, 'changed')
    const draftParent = await f.page(owner, open, 'Secret parent', { draft: 'x' }) // a draft is its creator's alone
    const orphan = await f.page(owner, open, 'Orphan', { published: 'x', parentId: draftParent })

    const text = await list(reader)
    expect(row(text, top)).toBe(`- Top (${top}) · published`)
    expect(row(text, child)).toBe(`- Child (${child}) · unpublished changes · in ${top}`)
    expect(row(text, orphan)).toBe(`- Orphan (${orphan}) · published`)
    expect(text).not.toContain(draftParent)
    expect(row(await list(owner), orphan)).toBe(`- Orphan (${orphan}) · published · in ${draftParent}`)
    expect(row(await list(owner), draftParent)).toBe(`- Secret parent (${draftParent}) · draft`)

    expect(await list(reader, { parentId: top })).toBe(`- Child (${child}) · unpublished changes · in ${top}`)
    expect(await list(reader, { parentId: draftParent })).toBe('error: parent page not found')
  })

  it('lists as unpublished only what the caller could publish, so a reader gets nothing', async () => {
    const changed = await f.page(owner, open, 'Changed', { published: 'x', draft: 'y' })
    const clean = await f.page(owner, open, 'Clean', { published: 'x' })
    const text = await list(editor, { filter: 'unpublished' })
    expect(row(text, changed)).toBeDefined()
    expect(row(text, clean)).toBeUndefined()
    expect(await list(reader, { filter: 'unpublished' })).toBe('no visible pages')
  })

  it('counts a link from a visible page toward unlinked and ignores one from a hidden page', async () => {
    const target = await f.page(owner, open, 'Target', { published: 'x' })
    const before = await list(reader, { filter: 'unlinked' })
    expect(row(before, target)).toBeDefined()
    await f.page(owner, closed, 'Hidden source', { published: `[t](/p/${target})` })
    expect(await list(reader, { filter: 'unlinked' })).toBe(before)
    expect(row(await list(owner, { filter: 'unlinked' }), target)).toBeUndefined()
    await f.page(owner, open, 'Visible source', { published: `[t](/p/${target})` })
    expect(row(await list(reader, { filter: 'unlinked' }), target)).toBeUndefined()
  })

  it('finds one visible source behind many hidden ones for unlinked', async () => {
    const target = await f.page(owner, open, 'Popular', { published: 'x' })
    const visible = await f.page(owner, open, 'The one', { published: 'x' })
    // Ids that sort before every real one, so the visible source is the last to be looked at.
    const hidden = Array.from({ length: 12 }, () => `00000000${randomUUID().slice(8)}`)
    for (const id of hidden) await f.admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${id}, ${f.tenant.id}, ${closed}, 'h')`
    const link = (from: string) => f.admin`INSERT INTO page_links (tenant_id, from_page_id, to_page_id, type) VALUES (${f.tenant.id}, ${from}, ${target}, 'link')`
    for (const h of hidden) await link(h)
    expect(row(await list(reader, { filter: 'unlinked' }), target)).toBeDefined()
    await link(visible)
    expect(row(await list(reader, { filter: 'unlinked' }), target)).toBeUndefined()
  })

  it('reads deleted, trashed, private and never-existing broken_links the same', async () => {
    const [deleted, trashed] = [await f.page(owner, open, 'D', { published: 'x' }), await f.page(owner, open, 'T', { published: 'x' })]
    const hidden = await f.page(owner, closed, 'H', { published: 'x' })
    const fine = await f.page(owner, open, 'Fine', { published: 'x' })
    const from: string[] = []
    for (const to of [deleted, trashed, hidden, randomUUID()]) from.push(await f.page(owner, open, 'From', { published: `[a](/p/${to}) [b](/p/${fine})` }))
    await deletePage(f.db, fgaClient, f.app.searchDriver, { pageId: deleted, userId: owner })
    await trashPage(f.db, fgaClient, f.app.searchDriver, { pageId: trashed, userId: owner })
    const text = await list(reader, { filter: 'broken_links' })
    expect(from.map((id) => row(text, id))).toEqual(from.map((id) => `- From (${id}) · published · 1 link to pages you cannot open`))
    expect(row(text, fine)).toBeUndefined()
    for (const id of [deleted, trashed, hidden]) expect(text).not.toContain(id)
  })
})

describe('search', () => {
  const tagged = (tag: string, body = 'x') => `---\ntags: [${tag}]\n---\n${body}`

  it('prints the excerpt, the space and the link, and never a hit the caller cannot open', async () => {
    const seen = await f.page(owner, open, 'Run [book]', { published: 'x' })
    const hidden = await f.page(owner, closed, 'Hidden hit', { published: 'x' })
    const draft = await f.page(owner, open, 'Draft hit', { draft: 'x' })
    const hit = (id: string, spaceId: string, title: string) => ({ id, spaceId, title, tenantId: f.tenant.id, snippet: `${title}\n  excerpt` })
    const index = vi.spyOn(f.app.searchDriver, 'search').mockResolvedValue([hit(hidden, closed, 'Hidden hit'), hit(draft, open, 'Draft hit'), hit(seen, open, 'Run [book]')])
    try {
      expect((await f.tool(reader, 'search', { query: 'run', spaceId: open })).text)
        .toBe(`- Run [book] (${seen}) · space ${open} · [Run \\[book\\]](/p/${seen})\n  Run [book] excerpt`)
      expect(index.mock.calls[0]![0]).toMatchObject({ q: 'run', spaceId: open, tenantId: f.tenant.id, userId: reader })
      expect((await f.tool(reader, 'search', { query: 'run', tag: 'nope' })).text).toBe('no results')
    } finally { index.mockRestore() }
  })

  it('filters by tag to openable pages in the asked space, and a query must match too', async () => {
    const seen = await f.page(owner, open, 'Seen', { published: tagged('OnCall') })
    const hidden = await f.page(owner, closed, 'Unseen', { published: tagged('oncall') })
    const other = await f.page(owner, open, 'Untagged', { published: 'x' })
    const { text } = await f.tool(reader, 'search', { tag: ' oncall ' })
    expect(text).toBe(`- Seen (${seen}) · space ${open} · [Seen](/p/${seen})`)
    expect((await f.tool(owner, 'search', { tag: 'oncall' })).text).toContain(hidden)
    expect((await f.tool(owner, 'search', { tag: 'oncall', spaceId: open })).text).not.toContain(hidden)
    const index = vi.spyOn(f.app.searchDriver, 'search').mockResolvedValue([other, seen].map((id) => ({ id, spaceId: open, title: 'Any', tenantId: f.tenant.id })))
    try {
      const both = (await f.tool(reader, 'search', { query: 'any', tag: 'oncall' })).text
      expect(both).toContain(seen)
      expect(both).not.toContain(other)
    } finally { index.mockRestore() }
  })
})

describe('list_tags', () => {
  it('a tag that only a hidden page carries is not named', async () => {
    await f.page(owner, open, 'A', { published: '---\ntags: [Zeta shown]\n---\n' })
    await f.page(owner, closed, 'B', { published: '---\ntags: [zeta secret]\n---\n' })
    expect((await f.tool(reader, 'list_tags', { prefix: 'zeta' })).text).toBe('- Zeta shown')
    expect((await f.tool(owner, 'list_tags', { prefix: 'zeta' })).text).toBe('- zeta secret\n- Zeta shown')
    expect((await f.tool(reader, 'list_tags', { prefix: 'nothing' })).text).toBe('no tags')
  })
})

describe('suggest_links', () => {
  it('names pages with shared links that are not linked yet, and no hidden one on either end', async () => {
    const hub = await f.page(owner, open, 'Hub', { published: 'x' })
    const secretHub = await f.page(owner, closed, 'Secret hub', { published: 'x' })
    const near = await f.page(owner, open, 'Near', { published: `[h](/p/${hub}) [s](/p/${secretHub})` })
    const linked = await f.page(owner, open, 'Linked', { published: `[h](/p/${hub})` })
    const hidden = await f.page(owner, closed, 'Hidden near', { published: `[h](/p/${hub})` })
    const viaSecret = await f.page(owner, open, 'Via secret', { published: `[s](/p/${secretHub})` })
    const me = await f.page(owner, open, 'Me', { published: `[h](/p/${hub}) [s](/p/${secretHub}) [l](/p/${linked})` })
    expect((await f.tool(reader, 'suggest_links', { pageId: me })).text).toBe(`- Near (${near}) · both link to "Hub" · [Near](/p/${near})`)
    const all = (await f.tool(owner, 'suggest_links', { pageId: me })).text
    for (const id of [near, hidden, viaSecret]) expect(all).toContain(id)
    expect(all).not.toContain(linked)
    expect((await f.tool(reader, 'suggest_links', { pageId: hub })).text).toBe('no suggestions')
  })
})

describe('list_templates', () => {
  it('lists what the caller can use, by an id create_page takes', async () => {
    expect((await f.tool(reader, 'list_templates')).text).toBe('no templates')
    const from = await f.page(owner, open, 'From', { published: 'body' })
    const mine = await saveTemplate(f.db, fgaClient, { tenantId: f.tenant.id, userId: owner, fromPageId: from, name: 'Minutes', scope: 'personal' })
    expect((await f.tool(owner, 'list_templates')).text).toBe(`- Minutes (${mine.id}) · personal`)
    expect((await f.tool(reader, 'list_templates')).text).toBe('no templates')
    expect((await f.tool(owner, 'create_page', { spaceId: open, templateId: mine.id })).text).toMatch(/^created page /)
  })
})
