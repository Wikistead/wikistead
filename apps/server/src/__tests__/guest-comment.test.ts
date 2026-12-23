import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { mintGuestToken, verifyGuestToken } from '@wikistead/auth'
import { buildApp } from '../app.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const SPACE = 'gc-space'
const PAGE = 'gc-page'
const VLINK = 'gc-view-link'
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }

let app: FastifyInstance
let viewTok: string
const tuples = [
  { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` },
  { user: `space:${SPACE}`, relation: 'space', object: `page:${PAGE}` },
  { user: `share_link:${VLINK}`, relation: 'view_direct', object: `page:${PAGE}` }, // a VIEW link (view/edit only)
]
const commentOpenTuple = { user: 'share_link:*', relation: 'comment_open', object: `space:${SPACE}` }
const setCommentsOpen = (on: boolean) => (on ? writeTuples : deleteTuples)(fgaClient, [commentOpenTuple]).catch(() => {})
const H = (tok: string) => ({ host: 'dev.localhost', authorization: `Bearer ${tok}` })

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'Guest Comment Space') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${PAGE}, ${TENANT}, ${SPACE}, 'Guest Comment Page') ON CONFLICT (id) DO NOTHING`
  await writeTuples(fgaClient, tuples)
  await setCommentsOpen(true) // open by default in this suite
  viewTok = await mintGuestToken(guestCfg, { tenantId: TENANT, shareLinkId: VLINK, resource: { type: 'page', id: PAGE }, capability: 'view' })
})

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, [...tuples, commentOpenTuple]).catch(() => {})
  await admin`DELETE FROM comments WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM comment_threads WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${PAGE}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await admin.end()
  await pool.end()
})

describe('guest commenting (view link + comment_open)', () => {
  it('a view-link guest (comments open) creates a thread under a guest label', async () => {
    const create = await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'hello from a guest' } })
    expect(create.statusCode).toBe(201)
    const list = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: H(viewTok) })
    const body = list.json() as { threads: { comments: { body: string; authorSub: string }[] }[] }
    const c = body.threads.flatMap((t) => t.comments).find((c) => c.body === 'hello from a guest')!
    // The author is a per-session guest id, never a member sub or the raw share-link id.
    const claims = await verifyGuestToken(guestCfg, viewTok)
    expect(c.authorSub).toBe(claims.anonId)
    expect(c.authorSub).toMatch(/^anon:[0-9a-f]{12}$/)
    expect(c.authorSub.startsWith('user:')).toBe(false)
  })

  it('a view-link guest (comments open) can reply to a thread', async () => {
    const create = await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'root' } })
    const { threadId } = create.json() as { threadId: string }
    const reply = await app.inject({ method: 'POST', url: `/comments/threads/${threadId}/comments`, headers: H(viewTok), payload: { body: 'a guest reply' } })
    expect(reply.statusCode).toBe(201)
  })

  // A view-link guest must not delete a member's comment: the guest authorId `guest:<shareLink>` never
  // matches a member's sub.
  it('a view-link guest cannot delete a member\'s comment (403, comment survives)', async () => {
    const [{ id: threadId }] = await admin<[{ id: string }]>`
      INSERT INTO comment_threads (tenant_id, page_id, kind, created_by)
      VALUES (${TENANT}, ${PAGE}, 'page', 'cmt-member') RETURNING id`
    const [{ id: cid }] = await admin<[{ id: string }]>`
      INSERT INTO comments (tenant_id, thread_id, body, author_sub)
      VALUES (${TENANT}, ${threadId}, 'a member wrote this', 'cmt-member') RETURNING id`

    const del = await app.inject({ method: 'DELETE', url: `/comments/${cid}`, headers: H(viewTok) })
    expect(del.statusCode).toBe(403) // guest authorId `guest:gc-view-link` ≠ author_sub `cmt-member`

    const [row] = await admin<[{ deleted_at: Date | null }]>`SELECT deleted_at FROM comments WHERE id = ${cid}`
    expect(row!.deleted_at).toBeNull() // the member's comment was not deleted
  })

  it('canModify is true only for the guest\'s own comments', async () => {
    // A member's comment + the guest's own comment on the same page.
    const [{ id: mThread }] = await admin<[{ id: string }]>`
      INSERT INTO comment_threads (tenant_id, page_id, kind, created_by) VALUES (${TENANT}, ${PAGE}, 'page', 'cmt-member2') RETURNING id`
    await admin`INSERT INTO comments (tenant_id, thread_id, body, author_sub) VALUES (${TENANT}, ${mThread}, 'member owns this', 'cmt-member2')`
    await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'guest owns this too' } })

    const list = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: H(viewTok) })
    const all = (list.json() as { threads: { comments: { body: string; canModify: boolean }[] }[] }).threads.flatMap((t) => t.comments)
    expect(all.find((c) => c.body === 'member owns this')!.canModify).toBe(false) // guest can't modify a member's
    expect(all.find((c) => c.body === 'guest owns this too')!.canModify).toBe(true) // but can modify its own
  })

  it('a view-link guest can delete its own comment', async () => {
    const create = await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'guest owns this' } })
    const { threadId } = create.json() as { threadId: string }
    const list = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: H(viewTok) })
    const body = list.json() as { threads: { id: string; comments: { id: string; body: string }[] }[] }
    const own = body.threads.find((t) => t.id === threadId)!.comments.find((c) => c.body === 'guest owns this')!
    const del = await app.inject({ method: 'DELETE', url: `/comments/${own.id}`, headers: H(viewTok) })
    expect(del.statusCode).toBe(204) // author_sub === guest:<link>
  })

  it('with comments closed, a view-link guest is admitted but gets 403 on comment', async () => {
    await setCommentsOpen(false)
    try {
      const res = await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'should 403' } })
      expect(res.statusCode).toBe(403) // view token admitted (guest:'view'), then the FGA comment check denies
      // The guest can still list because the toggle does not affect view.
      const list = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: H(viewTok) })
      expect(list.statusCode).toBe(200)
    } finally {
      await setCommentsOpen(true)
    }
  })

  it('a view-link guest can list comments (viewers see comments regardless of the toggle)', async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: H(viewTok) })
    expect(res.statusCode).toBe(200)
  })

  it('a guest cannot reach the member @mention directory', async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${PAGE}/mentionable`, headers: H(viewTok) })
    expect(res.statusCode).toBe(401) // member-only route: no guest config
  })

  it('a guest token cannot comment on another page (404)', async () => {
    const res = await app.inject({ method: 'POST', url: `/pages/some-other-page/comments`, headers: H(viewTok), payload: { body: 'x' } })
    // The token is not bound to one page (a folder link must reach descendants), so the FGA check is the
    // only gate. It denies with 404 so the page's existence is not revealed.
    expect(res.statusCode).toBe(404)
  })

  // Without view access the comment route returns 404 so that existence is not revealed.
  it('a guest whose view grant was revoked gets 404, not 403, on comment', async () => {
    await deleteTuples(fgaClient, [tuples[2]!]).catch(() => {}) // remove the VIEW-link view_base tuple
    try {
      const res = await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'x' } })
      expect(res.statusCode).toBe(404) // existence stays hidden
    } finally {
      await writeTuples(fgaClient, [tuples[2]!]).catch(() => {})
    }
  })

  // The guest page reads canComment from /published to decide whether to show the composer.
  it('the /published endpoint reports canComment for the guest, tracking comment_open', async () => {
    const open = await app.inject({ method: 'GET', url: `/pages/${PAGE}/published`, headers: H(viewTok) })
    expect(open.statusCode).toBe(200)
    expect((open.json() as { canComment: boolean }).canComment).toBe(true) // open → composer shows
    await setCommentsOpen(false)
    try {
      const closed = await app.inject({ method: 'GET', url: `/pages/${PAGE}/published`, headers: H(viewTok) })
      expect((closed.json() as { canComment: boolean }).canComment).toBe(false) // closed → no composer (view still 200)
    } finally {
      await setCommentsOpen(true)
    }
  })
})

// The DELETE and PATCH routes need their own ownership/FGA checks. Hiding the button is not enough.
describe('comment delete and edit authz', () => {
  let memberCommentId = ''

  beforeAll(async () => {
    // A member comment, inserted directly so the author is a real member sub.
    const [t] = await admin<{ id: string }[]>`
      INSERT INTO comment_threads (tenant_id, page_id, kind, created_by) VALUES (${TENANT}, ${PAGE}, 'page', 'dev-user') RETURNING id`
    const [c] = await admin<{ id: string }[]>`
      INSERT INTO comments (tenant_id, thread_id, body, author_sub) VALUES (${TENANT}, ${t!.id}, 'a member comment', 'dev-user') RETURNING id`
    memberCommentId = c!.id
  })

  it('a view-link guest cannot delete a member\'s comment', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/comments/${memberCommentId}`, headers: H(viewTok) })
    expect(res.statusCode).toBe(403) // not the author, not an admin
    const [row] = await admin<{ deleted_at: Date | null }[]>`SELECT deleted_at FROM comments WHERE id = ${memberCommentId}`
    expect(row!.deleted_at).toBeNull() // not deleted
  })

  it('a view-link guest cannot edit a member\'s comment (403)', async () => {
    const res = await app.inject({ method: 'PATCH', url: `/comments/${memberCommentId}`, headers: H(viewTok), payload: { body: 'hijacked' } })
    expect(res.statusCode).toBe(403)
    const [row] = await admin<{ body: string }[]>`SELECT body FROM comments WHERE id = ${memberCommentId}`
    expect(row!.body).toBe('a member comment') // unchanged
  })

  it('a view-only guest cannot delete even with comments closed', async () => {
    await setCommentsOpen(false)
    try {
      const res = await app.inject({ method: 'DELETE', url: `/comments/${memberCommentId}`, headers: H(viewTok) })
      expect(res.statusCode).toBe(403)
    } finally {
      await setCommentsOpen(true)
    }
  })

  it('a guest can delete their own comment', async () => {
    const create = await app.inject({ method: 'POST', url: `/pages/${PAGE}/comments`, headers: H(viewTok), payload: { body: 'my own guest comment' } })
    expect(create.statusCode).toBe(201)
    const list = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: H(viewTok) })
    const body = list.json() as { threads: { comments: { id: string; body: string }[] }[] }
    const own = body.threads.flatMap((t) => t.comments).find((c) => c.body === 'my own guest comment')!
    const del = await app.inject({ method: 'DELETE', url: `/comments/${own.id}`, headers: H(viewTok) })
    expect(del.statusCode).toBe(204) // same share-link principal == author → allowed
  })
})
