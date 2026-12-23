// Drafts are as private over MCP as in the app. Versions, outline and headings cover only what one may read.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fakeCollabFlush, mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string
let viewer: string
let editor: string
let pageId: string
const PUBLISHED = '# Setup\n\nold line\n\n## Tools\n\nhammer\n\n# Use\n\nswing\n'
const DRAFT = PUBLISHED.replace('old line', 'secret draft line')

beforeAll(async () => {
  f = await mcpFixture('tmcpread')
  owner = await f.member('Owner')
  viewer = await f.member('Viewer')
  editor = await f.member('Editor')
  const spaceId = await f.space(owner)
  await f.grant([
    { user: `user:${viewer}`, relation: 'viewer_member', object: `space:${spaceId}` },
    { user: `user:${editor}`, relation: 'editor_member', object: `space:${spaceId}` },
  ])
  pageId = await f.page(owner, spaceId, 'Handbook', { published: PUBLISHED, draft: DRAFT })
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

describe('a draft is only for those who may edit', () => {
  const DRAFT_READS: [string, object][] = [
    ['get_page', { version: 'draft' }],
    ['get_page', { version: 'draft', format: 'outline' }],
    ['get_page', { version: 'draft', heading: 'Setup' }],
    ['diff_page', {}],
    ['diff_page', { from: 'draft', to: 'published' }],
  ]
  it.each(DRAFT_READS)('a viewer gets the stranger’s answer from %s %j', async (name, args) => {
    const denied = await f.tool(viewer, name, { pageId, ...args })
    expect(denied).toMatchObject({ isError: true, text: 'error: page not found' })
    expect(await f.tool(viewer, name, { pageId: randomUUID(), ...args })).toEqual(denied)
  })

  it('an editor reads it, with the words that are still only live', async () => {
    const stop = await fakeCollabFlush(f, (id) => f.setDraft(id, `${DRAFT}\njust typed`))
    try {
      const r = await f.tool(editor, 'get_page', { pageId, version: 'draft' })
      expect(r.text).toBe(`# Handbook\n\n${DRAFT}\njust typed`)
    } finally { stop(); await f.setDraft(pageId, DRAFT) }
  })

  it('a viewer’s plain read never mentions it', async () => {
    expect((await f.tool(viewer, 'get_page', { pageId })).text).toBe(`# Handbook\n\n${PUBLISHED}`)
  })
})

describe('outline, headings and versions', () => {
  it('lists headings in the outline, and heading returns one section with its sub-sections', async () => {
    expect((await f.tool(viewer, 'get_page', { pageId, format: 'outline' })).text).toBe('# Handbook\n\n# Setup\n## Tools\n# Use')
    expect((await f.tool(viewer, 'get_page', { pageId, heading: 'setup' })).text).toBe('# Handbook\n\n# Setup\n\nold line\n\n## Tools\n\nhammer')
    expect((await f.tool(viewer, 'get_page', { pageId, heading: 'Nope' })).text).toBe('error: no section has that heading')
  })

  it('diff_page shows what publishing would change', async () => {
    const r = await f.tool(editor, 'diff_page', { pageId })
    expect(r.text).toContain('-old line\n+secret draft line')
    expect((await f.tool(viewer, 'diff_page', { pageId, from: 'published', to: 'published' })).text).toBe('no differences')
  })

  it('reads an old version by id and tells only openers that an id is wrong', async () => {
    const [rev] = await f.admin<{ id: string }[]>`SELECT id FROM revisions WHERE page_id = ${pageId}`
    expect((await f.tool(viewer, 'get_page', { pageId, version: rev!.id })).text).toBe(`# Handbook\n\n${PUBLISHED}`)
    expect((await f.tool(viewer, 'get_page', { pageId, version: randomUUID() })).text).toBe('error: version not found')
    const stranger = await f.member('Stranger')
    expect((await f.tool(stranger, 'get_page', { pageId, version: rev!.id })).text).toBe('error: page not found')
  })

  it('a very long page is cut, and says how to read on', async () => {
    const id = await f.page(owner, await f.space(owner, 'Long'), 'Long', { draft: 'x'.repeat(256_100) })
    const r = await f.tool(owner, 'get_page', { pageId: id, version: 'draft' })
    expect(r.text.length).toBeLessThan(256_300)
    expect(r.text).toMatch(/\(cut at 256000 characters; pass heading/)
  })
})
