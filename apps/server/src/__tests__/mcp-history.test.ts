import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { deleteTuples, fgaClient } from '@wikistead/authz'
import { publishPage } from '../routes/pages.js'
import { fakeCollabFlush, mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string
let editor: string
let space: string
const publish = async (pageId: string, text: string) => {
  await f.setDraft(pageId, text)
  await publishPage(f.db, fgaClient, f.app.searchDriver, f.app.storageDriver, { pageId, subject: `user:${owner}`, createdBy: `user:${owner}` })
}
const oldest = async (pageId: string) =>
  (await f.admin<{ id: string }[]>`SELECT id FROM revisions WHERE page_id = ${pageId} ORDER BY created_at LIMIT 1`)[0]!.id
const stored = async (pageId: string) => {
  const [row] = await f.admin<{ ydoc: Buffer; published_md: string }[]>`SELECT ydoc, published_md FROM pages WHERE id = ${pageId}`
  const doc = new Y.Doc()
  Y.applyUpdate(doc, new Uint8Array(row!.ydoc))
  return { doc, draft: doc.getText('content').toString(), published: row!.published_md }
}
const trashed = async (id: string) => (await f.admin<{ deleted_root_id: string | null }[]>`SELECT deleted_root_id FROM pages WHERE id = ${id}`)[0]!.deleted_root_id

beforeAll(async () => {
  f = await mcpFixture('tmcphist')
  owner = await f.member('Owner')
  editor = await f.member('Editor')
  space = await f.space(owner, 'S')
  await f.grant([{ user: `user:${editor}`, relation: 'editor_member', object: `space:${space}` }])
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

describe('list_versions', () => {
  it('lists the newest first and pages', async () => {
    const pageId = await f.page(owner, space, 'Long', { published: 'v' })
    await f.admin`INSERT INTO revisions (tenant_id, page_id, ydoc_key, title, created_by, created_at)
      SELECT ${f.tenant.id}, ${pageId}, 'k', 'old ' || n, ${`user:${owner}`}, now() - n * interval '1 minute' FROM generate_series(1, 104) n`
    const first = await f.tool(editor, 'list_versions', { pageId })
    expect(first.text).toMatch(/^- Long \([0-9a-f-]{36}\) · \S+Z · by Owner\n- old 1 \(/)
    const cursor = /more after (\S+) /.exec(first.text)![1]!
    const second = await f.tool(editor, 'list_versions', { pageId, cursor })
    expect(second.text.split('\n').at(-1)).toMatch(/^- old 104 \(/)
    expect(new Set([...`${first.text}\n${second.text}`.matchAll(/^- .*\(([0-9a-f-]{36})\)/gm)].map((m) => m[1])).size).toBe(105)
  })
})

describe('restore_version', () => {
  it('publishes the old text at once, keeping the replaced version and a clean draft', async () => {
    const pageId = await f.page(owner, space, 'R', { published: 'one' })
    const versionId = await oldest(pageId)
    await publish(pageId, 'two')
    expect((await f.tool(editor, 'restore_version', { pageId, versionId })).text).toBe(`restored version ${versionId} of page ${pageId} and published it`)
    expect(await stored(pageId)).toMatchObject({ draft: 'one', published: 'one' })
    const kept = (await f.tool(editor, 'list_versions', { pageId })).text.split('\n')
    expect(kept).toHaveLength(3)
    const replaced = /\(([0-9a-f-]{36})\)/.exec(kept[1]!)![1]!
    expect((await f.tool(editor, 'get_page', { pageId, version: replaced })).text).toBe('# R\n\ntwo')
  })

  it('refuses over unpublished (or only live) changes until told to discard them', async () => {
    const pageId = await f.page(owner, space, 'D', { published: 'one' })
    const versionId = await oldest(pageId)
    const stop = await fakeCollabFlush(f, () => f.setDraft(pageId, 'one, and words only the live document had'))
    try {
      expect((await f.tool(editor, 'restore_version', { pageId, versionId })).text).toMatch(/^error: the page has unpublished changes .* pass discardDraft: true$/)
      expect((await stored(pageId)).draft).toBe('one, and words only the live document had')
      expect((await f.tool(editor, 'restore_version', { pageId, versionId, discardDraft: true })).isError).toBe(false)
    } finally { stop() }
    expect(await stored(pageId)).toMatchObject({ draft: 'one', published: 'one' })
  })

  it('edits the same document, so what someone types meanwhile stays', async () => {
    const pageId = await f.page(owner, space, 'C', { published: 'one' })
    const versionId = await oldest(pageId)
    await publish(pageId, 'one\n\ntwo')
    const { doc: live } = await stored(pageId)
    live.getText('content').insert(0, 'typed meanwhile. ')
    await f.tool(editor, 'restore_version', { pageId, versionId })
    Y.applyUpdate(live, Y.encodeStateAsUpdate((await stored(pageId)).doc))
    expect(live.getText('content').toString()).toBe('typed meanwhile. one')
  })

  it('reading is not enough', async () => {
    const reader = await f.member('Reader')
    await f.grant([{ user: `user:${reader}`, relation: 'viewer_member', object: `space:${space}` }])
    const pageId = await f.page(owner, space, 'V', { published: 'one' })
    for (const versionId of [await oldest(pageId), 'nope']) {
      expect((await f.tool(reader, 'restore_version', { pageId, versionId })).text).toBe('error: cannot restore that page')
    }
  })
})

describe('trash_page', () => {
  it('moves a page alone, and asks first when visible pages would go along', async () => {
    const root = await f.page(owner, space, 'Root', { published: 'x' })
    const child = await f.page(owner, space, 'Child', { published: 'x', parentId: root })
    const leaf = await f.page(owner, space, 'Leaf', { published: 'x', parentId: child })
    expect((await f.tool(editor, 'trash_page', { pageId: root })).text).toBe('error: 2 pages under it would go along; pass includeChildren: true to move them too')
    expect(await trashed(root)).toBeNull()
    expect((await f.tool(editor, 'trash_page', { pageId: leaf })).text).toBe(`moved page ${leaf} to the trash; it can be restored in the app for 30 days`)
    expect(await trashed(leaf)).toBe(leaf)
    expect((await f.tool(editor, 'trash_page', { pageId: root })).text).toMatch(/^error: 1 page under it /) // the trashed one is gone already
    expect((await f.tool(editor, 'trash_page', { pageId: root, includeChildren: true })).isError).toBe(false)
    expect(await trashed(child)).toBe(root)
    expect((await f.tool(editor, 'get_page', { pageId: child })).text).toBe('error: page not found')
  })

  it('one untrashable descendant refuses the whole move without naming it', async () => {
    const root = await f.page(owner, space, 'Folder', { published: 'x' })
    const secret = await f.page(owner, space, 'Unpublished plans', { parentId: root, draft: 'x' }) // a draft is its creator's alone
    const alone = await f.tool(editor, 'trash_page', { pageId: root })
    expect(alone).toMatchObject({ isError: true, text: 'error: cannot move that page to the trash' })
    expect(await f.tool(editor, 'trash_page', { pageId: root, includeChildren: true })).toEqual(alone)
    expect([await trashed(root), await trashed(secret)]).toEqual([null, null])
  })

  it('a hidden page below is not counted for someone who may delete the folder', async () => {
    const root = await f.page(owner, space, 'Mine', { published: 'x' })
    const mate = await f.member('Mate')
    const access = [{ user: `user:${mate}`, relation: 'editor_member', object: `space:${space}` }]
    await f.grant(access)
    await f.page(mate, space, 'Mate draft', { parentId: root, draft: 'x' })
    const shown = await f.page(owner, space, 'Shown', { parentId: root, published: 'x' })
    expect((await f.tool(owner, 'trash_page', { pageId: root })).text).toMatch(/^error: 1 page under it /)
    expect(await trashed(shown)).toBeNull()
    await deleteTuples(fgaClient, access)
  })
})
