// An inline comment stores the text it was placed on. On a page with unpublished changes that can be
// draft text, so a reader without `edit` gets it only when the published page contains it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fgaClient } from '@wikistead/authz'
import { mintGuestToken } from '@wikistead/auth'
import { listCommentThreads } from '../routes/comments.js'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

const PUBLISHED = 'text everyone can read'
const DRAFT = 'text nobody was shown yet'
const LINK = { view: 'cquote-view', edit: 'cquote-edit' }
let f: McpFixture
let writer: string, reader: string, commenter: string
let pageId: string, draftOnly: string

beforeAll(async () => {
  f = await mcpFixture('tcquote')
  writer = await f.member('Writer'); reader = await f.member('Reader'); commenter = await f.member('Commenter')
  const spaceId = await f.space(writer)
  pageId = await f.page(writer, spaceId, 'Quoted', { published: `intro ${PUBLISHED}.`, draft: `intro ${PUBLISHED}. ${DRAFT}` })
  draftOnly = await f.page(writer, spaceId, 'Never published', { draft: DRAFT })
  await f.grant([
    { user: `user:${reader}`, relation: 'view_direct', object: `page:${pageId}` },
    { user: `user:${commenter}`, relation: 'comment_direct', object: `page:${pageId}` },
    { user: `share_link:${LINK.view}`, relation: 'view_direct', object: `page:${pageId}` },
    { user: `share_link:${LINK.edit}`, relation: 'edit_direct', object: `page:${pageId}` },
    { user: `user:${reader}`, relation: 'view_direct', object: `page:${draftOnly}` },
  ])
  for (const [id, quotedText] of [[pageId, PUBLISHED], [pageId, DRAFT], [draftOnly, DRAFT]] as const) {
    const res = await f.http(writer, 'POST', `/pages/${id}/comments`, { body: `on: ${quotedText === DRAFT ? 'draft' : 'published'}`, kind: 'inline', quotedText })
    expect(res.status).toBe(201)
  }
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

type Thread = { quotedText: string | null; comments: { body: string }[] }
const byBody = (threads: Thread[]) => Object.fromEntries(threads.map((t) => [t.comments[0]!.body, t.quotedText]))
const asMember = async (sub: string, id = pageId) => {
  const res = await f.http(sub, 'GET', `/pages/${id}/comments`)
  expect(res.status).toBe(200)
  return byBody((res.body as { threads: Thread[] }).threads)
}
const asGuest = async (capability: 'view' | 'edit') => {
  const token = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, {
    tenantId: f.tenant.id, shareLinkId: LINK[capability], resource: { type: 'page', id: pageId }, capability,
  })
  const res = await f.app.inject({ method: 'GET', url: `/pages/${pageId}/comments`, headers: { host: f.tenant.H.host, authorization: `Bearer ${token}` } })
  expect(res.statusCode, res.body).toBe(200)
  return byBody((res.json() as { threads: Thread[] }).threads)
}

const ALL = { 'on: published': PUBLISHED, 'on: draft': DRAFT }
const READABLE = { 'on: published': PUBLISHED, 'on: draft': null }

describe('the quote on an inline comment', () => {
  it('reaches people who can edit in full', async () => {
    expect(await asMember(writer)).toEqual(ALL)
    expect(await asGuest('edit')).toEqual(ALL)
  })

  it('keeps the thread and drops a draft-only quote for everyone else', async () => {
    expect(await asMember(reader)).toEqual(READABLE)
    expect(await asMember(commenter)).toEqual(READABLE)
    expect(await asGuest('view')).toEqual(READABLE)
  })

  it('has no published text to match on a page that was never published', async () => {
    expect(await asMember(reader, draftOnly)).toEqual({ 'on: draft': null })
  })

  it('is filtered over MCP too', async () => {
    const seen = (await f.tool(reader, 'list_comments', { pageId })).text
    expect(seen).toContain(PUBLISHED)
    expect(seen).toContain('on: draft')
    expect(seen).not.toContain(DRAFT)
    expect((await f.tool(writer, 'list_comments', { pageId })).text).toContain(DRAFT)
  })

  it('appears once the text is published', async () => {
    await f.admin`UPDATE pages SET published_md = ${`intro ${DRAFT}`} WHERE id = ${pageId}`
    const { threads } = await listCommentThreads({ db: f.db, fga: fgaClient }, { tenantId: f.tenant.id, pageId, actor: { subject: `user:${reader}`, authorId: reader, memberSub: reader } })
    expect(byBody(threads)).toEqual({ 'on: published': null, 'on: draft': DRAFT })
  })
})
