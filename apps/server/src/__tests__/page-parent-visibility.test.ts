// Naming a parent or sibling the caller cannot open answers exactly like naming one that does not exist.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string
let editor: string
let stranger: string
let spaceId: string
let ownPage: string
let hiddenDraft: string
beforeAll(async () => {
  f = await mcpFixture('tmcpparent')
  owner = await f.member('Owner')
  editor = await f.member('Editor')
  stranger = await f.member('Stranger')
  spaceId = await f.space(owner)
  await f.grant([{ user: `user:${editor}`, relation: 'editor_member', object: `space:${spaceId}` }])
  hiddenDraft = await f.page(owner, spaceId, 'Secret plans') // never published: only its creator can open it
  ownPage = await f.page(editor, spaceId, 'Mine', { published: 'x' })
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

const countUnder = async (parent: string) => (await f.admin<{ n: number }[]>`SELECT count(*)::int AS n FROM pages WHERE parent_id = ${parent}`)[0]!.n

describe('a hidden parent is a missing parent', () => {
  it('refuses the create the same way and makes no page', async () => {
    const hidden = await f.http(editor, 'POST', `/spaces/${spaceId}/pages`, { title: 'child', parentId: hiddenDraft })
    const missing = await f.http(editor, 'POST', `/spaces/${spaceId}/pages`, { title: 'child', parentId: randomUUID() })
    expect(hidden.status).toBe(400)
    expect(hidden).toEqual(missing)
    expect(await countUnder(hiddenDraft)).toBe(0)
  })

  it('refuses the move the same way and leaves the page where it is', async () => {
    const hidden = await f.http(editor, 'PATCH', `/pages/${ownPage}/move`, { parentId: hiddenDraft })
    const missing = await f.http(editor, 'PATCH', `/pages/${ownPage}/move`, { parentId: randomUUID() })
    expect(hidden.status).toBe(400)
    expect(hidden).toEqual(missing)
    expect(await countUnder(hiddenDraft)).toBe(0)
  })

  it('does not treat a hidden page as a sibling in a move', async () => {
    const hidden = await f.http(editor, 'PATCH', `/pages/${ownPage}/move`, { parentId: null, afterId: hiddenDraft })
    const missing = await f.http(editor, 'PATCH', `/pages/${ownPage}/move`, { parentId: null, afterId: randomUUID() })
    expect(hidden.status).toBe(400)
    expect(hidden).toEqual(missing)
  })

  it('tells someone who may not move the page nothing about the destination', async () => {
    const real = await f.http(stranger, 'PATCH', `/pages/${ownPage}/move`, { parentId: hiddenDraft })
    const missing = await f.http(stranger, 'PATCH', `/pages/${ownPage}/move`, { parentId: randomUUID() })
    expect(real.status).toBe(403)
    expect(real).toEqual(missing)
  })

  it('the owner of the draft can nest under it', async () => {
    const r = await f.http(owner, 'POST', `/spaces/${spaceId}/pages`, { title: 'child', parentId: hiddenDraft })
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300)
  })
})
