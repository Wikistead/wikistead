// A comment stores a mention as `@` + the name without spaces. Members reading the thread are also given the
// name as written, so the screen can show it. The stored body does not change.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mintGuestToken } from '@wikistead/auth'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let writer: string
let pageId: string
const BODY = 'hello @BobBuilder and @TwinName and @nobody'

type Comment = { body: string; mentionNames?: Record<string, string> }
const only = (body: unknown) => (body as { threads: { comments: Comment[] }[] }).threads[0]!.comments[0]!

beforeAll(async () => {
  f = await mcpFixture('tcmention')
  writer = await f.member('Writer')
  await f.member('Bob Builder')
  await f.member('Twin Name')
  await f.member('Twin  Name')
  const spaceId = await f.space(writer)
  pageId = await f.page(writer, spaceId, 'Mentions', { published: 'text' })
  await f.grant([{ user: 'share_link:cmention', relation: 'view_direct', object: `page:${pageId}` }])
  expect((await f.http(writer, 'POST', `/pages/${pageId}/comments`, { body: BODY })).status).toBe(201)
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

describe('the names behind a comment mention', () => {
  it('gives a member the name as written, and leaves a tag two names share alone', async () => {
    const comment = only((await f.http(writer, 'GET', `/pages/${pageId}/comments`)).body)
    expect(comment.body).toBe(BODY)
    expect(comment.mentionNames).toEqual({ bobbuilder: 'Bob Builder' })
  })

  it('gives a guest nothing beyond the stored text', async () => {
    const token = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, {
      tenantId: f.tenant.id, shareLinkId: 'cmention', resource: { type: 'page', id: pageId }, capability: 'view',
    })
    const res = await f.app.inject({ method: 'GET', url: `/pages/${pageId}/comments`, headers: { host: f.tenant.H.host, authorization: `Bearer ${token}` } })
    expect(only(res.json()).mentionNames).toBeUndefined()
  })
})
