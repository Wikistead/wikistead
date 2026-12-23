import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ASSISTANT_TOOLS } from '../ai/assistant-tools.js'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let writer: string
let ada: string
let outsider: string
let pageId: string
beforeAll(async () => {
  f = await mcpFixture('tmcpcmt')
  writer = await f.member('Writer')
  ada = await f.member('Ada')
  outsider = await f.member('Olga')
  const spaceId = await f.space(writer)
  await f.grant([{ user: `user:${ada}`, relation: 'viewer_member', object: `space:${spaceId}` }])
  pageId = await f.page(writer, spaceId, 'Notes', { published: 'body' })
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

const notified = async (sub: string) => (await f.admin<{ n: number }[]>`SELECT count(*)::int AS n FROM notifications WHERE tenant_id = ${f.tenant.id} AND member_sub = ${sub}
  AND event_id IN (SELECT id FROM feed_events WHERE event_type = 'mention')`)[0]!.n
const commentEvents = async () => (await f.admin<{ actor: string }[]>`SELECT actor FROM feed_events WHERE page_id = ${pageId} AND event_type = 'comment.created'`).map((r) => r.actor)

describe('a comment is the same operation from every entry point', () => {
  it('MCP create_comment notifies the person it mentions and appears in the feed', async () => {
    const answer = await f.tool(writer, 'create_comment', { pageId, body: 'please look, @Ada' })
    expect(answer.isError, answer.text).toBe(false)
    expect(await notified(ada)).toBe(1)
    expect(await commentEvents()).toEqual([`user:${writer}`])
  })

  it('the built-in assistant does the same', async () => {
    const req = { db: f.db, tenant: { id: f.tenant.id, plan: 'pro' }, user: { sub: writer, groups: [] } }
    await ASSISTANT_TOOLS.find((t) => t.name === 'create_comment')!.run(req as never, f.app, { pageId, body: 'again, @Ada' })
    expect(await notified(ada)).toBe(2)
    expect(await commentEvents()).toHaveLength(2)
  })

  it('a reply over MCP notifies too', async () => {
    const { text } = await f.tool(writer, 'create_comment', { pageId, body: 'a thread' })
    const threadId = /thread ([0-9a-f-]{36})/.exec(text)![1]!
    const before = await notified(ada)
    expect((await f.tool(writer, 'create_comment', { pageId, threadId, body: 'over to you @Ada' })).text).toBe(`replied (thread ${threadId})`)
    expect(await notified(ada)).toBe(before + 1)
  })

  it('a person who cannot open the page is not notified by typing their name', async () => {
    await f.tool(writer, 'create_comment', { pageId, body: 'hello @Olga' })
    expect(await notified(outsider)).toBe(0)
  })
})

describe('reading and resolving threads', () => {
  it('lists open threads with their replies, resolves one, and finds it under resolved', async () => {
    const { text } = await f.tool(writer, 'create_comment', { pageId, body: 'line one\nline two' })
    const threadId = /thread ([0-9a-f-]{36})/.exec(text)![1]!
    await f.tool(writer, 'create_comment', { pageId, threadId, body: 'a reply' })
    const open = await f.tool(ada, 'list_comments', { pageId })
    expect(open.text).toMatch(new RegExp(`^- thread ${threadId} \\(open\\)\\n  - Writer, \\S+: line one\\n    line two\\n  - Writer, \\S+: a reply`))
    expect((await f.tool(writer, 'resolve_comment', { pageId, threadId, resolved: true })).text).toBe(`resolved thread ${threadId}`)
    expect((await f.tool(ada, 'list_comments', { pageId })).text).not.toContain(threadId)
    expect((await f.tool(ada, 'list_comments', { pageId, status: 'resolved' })).text).toContain(`- thread ${threadId} (resolved)`)
    await f.tool(writer, 'resolve_comment', { pageId, threadId, resolved: false })
    expect((await f.tool(ada, 'list_comments', { pageId, status: 'all' })).text).toContain(`- thread ${threadId} (open)`)
  })

  it('pages through more threads than one answer holds, without losing one', async () => {
    const other = await f.page(writer, await f.space(writer, 'Busy'), 'Busy', { published: 'x' })
    for (let i = 0; i < 32; i++) await f.tool(writer, 'create_comment', { pageId: other, body: `c${i}` })
    const first = await f.tool(writer, 'list_comments', { pageId: other })
    const cursor = /more after (\S+) /.exec(first.text)![1]!
    const second = await f.tool(writer, 'list_comments', { pageId: other, cursor })
    const ids = [...`${first.text}\n${second.text}`.matchAll(/^- thread (\S+)/gm)].map((m) => m[1])
    expect(new Set(ids).size).toBe(32)
    expect((await f.tool(writer, 'list_comments', { pageId: other, cursor: 'junk' })).text).toBe('error: invalid cursor — call again without it')
  })

  it('a thread is only reachable through its own page', async () => {
    const elsewhere = await f.page(writer, await f.space(writer, 'Elsewhere'), 'Elsewhere', { published: 'x' })
    const { text } = await f.tool(writer, 'create_comment', { pageId: elsewhere, body: 'there' })
    const threadId = /thread ([0-9a-f-]{36})/.exec(text)![1]!
    for (const [name, args] of [['create_comment', { body: 'x' }], ['resolve_comment', { resolved: true }]] as const) {
      expect((await f.tool(writer, name, { pageId, threadId, ...args })).text).toBe('error: thread not found')
    }
  })

  it('someone who may read but not comment is refused as before', async () => {
    const threadId = randomUUID()
    expect((await f.tool(ada, 'create_comment', { pageId, threadId, body: 'x' })).text).toBe('error: cannot comment on that page')
  })
})

describe('list_people', () => {
  it('names whom one can mention on a given page and never returns an email address', async () => {
    const r = await f.tool(writer, 'list_people', { pageId, query: 'ad' })
    expect(r.text).toBe(`- Ada (${ada}) · mention as @Ada`)
    expect((await f.tool(writer, 'list_people', { pageId })).text).not.toContain('Olga')
  })

  it('without a page it is the roster, which is for admins', async () => {
    expect(await f.tool(writer, 'list_people', { query: 'olga' })).toMatchObject({ isError: true, text: 'error: a page id is required' })
    const admin = await f.member('Root')
    await f.grant([{ user: `user:${admin}`, relation: 'admin', object: `tenant:${f.tenant.id}` }])
    const all = await f.tool(admin, 'list_people')
    expect(all.text).toContain(`- Olga (${outsider})`)
    expect(all.text).not.toContain('@tmcpcmt.test')
    expect((await f.tool(admin, 'list_people', { query: '%' })).text).toBe('no matching people')
  })
})
