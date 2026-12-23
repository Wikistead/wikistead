// Creating, renaming and moving pages and making spaces over MCP, at the authorization boundary.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deleteTuples, fgaClient } from '@wikistead/authz'
import { fakeCollabEdits, mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string
let editor: string
let spaceA: string
let spaceB: string
let pageA: string
const idIn = (text: string) => /[0-9a-f-]{36}/.exec(text)![0]
const row = async (id: string) => (await f.admin<{ title: string; space_id: string; parent_id: string | null; published_at: Date | null }[]>`
  SELECT title, space_id, parent_id, published_at FROM pages WHERE id = ${id}`)[0]!

beforeAll(async () => {
  f = await mcpFixture('tmcpwrite')
  owner = await f.member('Owner')
  editor = await f.member('Editor')
  spaceA = await f.space(owner, 'Space A')
  spaceB = await f.space(owner, 'Space B')
  await f.grant([{ user: `user:${editor}`, relation: 'editor_member', object: `space:${spaceA}` }])
  pageA = await f.page(owner, spaceA, 'Page A', { published: 'a' })
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

describe('create_page', () => {
  it('makes a subpage with its body in one call, as a draft', async () => {
    const pod = await fakeCollabEdits(f)
    try {
      const r = await f.tool(editor, 'create_page', { spaceId: spaceA, parentId: pageA, title: '  Child  ', content: '## Hello' })
      expect(r.text).toMatch(/^created page [0-9a-f-]{36}$/)
      const id = idIn(r.text)
      expect(await row(id)).toMatchObject({ title: 'Child', parent_id: pageA, published_at: null })
      expect((await f.tool(editor, 'get_page', { pageId: id, version: 'draft' })).text).toBe('# Child\n\n## Hello')
      expect(pod.requests).toMatchObject([{ op: 'append', user: `user:${editor}` }])
    } finally { pod.stop() }
  })

  it('names the page it made when the body write fails, so a retry makes no second', async () => {
    const r = await f.tool(owner, 'create_page', { spaceId: spaceA, title: 'Half', content: 'x' }) // no collab pod is running
    expect(r.isError).toBe(false)
    expect(r.text).toMatch(/^created page [0-9a-f-]{36}, but its body was not written \(no collab pod is available/)
    expect((await row(idIn(r.text))).title).toBe('Half')
  })

  it('takes content or a template, not both', async () => {
    const r = await f.tool(owner, 'create_page', { spaceId: spaceA, content: 'x', templateId: 'x' })
    expect(r.text).toBe('error: pass content or templateId, not both')
  })
})

describe('rename_page', () => {
  it('renames for an editor and passes on a reason only after the gate', async () => {
    expect((await f.tool(editor, 'rename_page', { pageId: pageA, title: ' Page  A2 ' })).text).toBe(`renamed page ${pageA} to "Page  A2"`)
    expect((await f.tool(editor, 'rename_page', { pageId: pageA, title: 'x'.repeat(201) })).text).toBe('error: title is longer than 200 characters')
    const stranger = await f.member('Stranger')
    expect((await f.tool(stranger, 'rename_page', { pageId: pageA, title: 'x'.repeat(201) })).text).toBe('error: cannot rename that page')
  })
})

describe('move_page', () => {
  it('moves within a space, and back to the top level', async () => {
    const child = await f.page(editor, spaceA, 'Mover', { published: 'x' })
    expect((await f.tool(editor, 'move_page', { pageId: child, parentId: pageA })).text).toBe(`moved page ${child}`)
    expect((await row(child)).parent_id).toBe(pageA)
    await f.tool(editor, 'move_page', { pageId: child, parentId: null })
    expect((await row(child)).parent_id).toBeNull()
    expect((await f.tool(editor, 'move_page', { pageId: child })).text).toBe('error: pass parentId, afterId or spaceId')
  })

  it('across spaces, edit on the page alone is refused', async () => {
    await f.grant([{ user: `user:${editor}`, relation: 'editor_member', object: `space:${spaceB}` }])
    try {
      expect(await f.tool(editor, 'move_page', { pageId: pageA, spaceId: spaceB })).toMatchObject({ isError: true, text: 'error: cannot move that page' })
      expect((await row(pageA)).space_id).toBe(spaceA)
    } finally { await deleteTuples(fgaClient, [{ user: `user:${editor}`, relation: 'editor_member', object: `space:${spaceB}` }]) }
  })

  it('refuses a cross-space move without destination edit, not confirming the space', async () => {
    const mine = await f.page(editor, spaceA, 'Mine', { published: 'x' }) // the creator may manage it
    const r = await f.tool(editor, 'move_page', { pageId: mine, spaceId: spaceB })
    expect(r).toMatchObject({ isError: true, text: 'error: cannot move that page' })
    expect(await f.tool(editor, 'move_page', { pageId: mine, spaceId: randomUUID() })).toEqual(r)
    expect((await row(mine)).space_id).toBe(spaceA)
  })

  it('says which space the page went to', async () => {
    const id = await f.page(owner, spaceA, 'Traveller', { published: 'x' })
    expect((await f.tool(owner, 'move_page', { pageId: id, spaceId: spaceB })).text).toBe(`moved page ${id} to the space "Space B" (${spaceB})`)
  })
})

describe('create_space', () => {
  it('follows the workspace rule on who may create one', async () => {
    const made = await f.tool(editor, 'create_space', { name: ' Team ' })
    expect(made.text).toMatch(/^created space "Team" \([0-9a-f-]{36}\)$/)
    const rule = { user: `tenant:${f.tenant.id}#member`, relation: 'space_creator', object: `tenant:${f.tenant.id}` }
    await deleteTuples(fgaClient, [rule])
    try {
      expect(await f.tool(editor, 'create_space', { name: 'Nope' })).toMatchObject({ isError: true, text: 'error: you cannot create spaces in this workspace' })
      expect(await f.admin`SELECT 1 FROM spaces WHERE tenant_id = ${f.tenant.id} AND name = 'Nope'`).toHaveLength(0)
    } finally { await f.grant([rule]) }
  })
})
