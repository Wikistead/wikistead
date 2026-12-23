// Page comments against real Postgres, OpenFGA and Valkey: authz, tenant isolation, and @mentions.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { pool } from '../db/pool.js'
import { fgaClient, writeTuples, deleteTuples } from '@wikistead/authz'
import { memberTuples, ensureMembers } from './helpers/membership.js'
import { buildApp } from '../app.js'
import { drainEmailOutbox } from '../email/outbox.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const TENANT = 'tenant_dev'
// A dedicated space and page, since other files create and delete the shared fixtures.
// dev-user reaches the page as admin through tenant → space → page inheritance.
const SPACE = 'cmt-test-space'
const PAGE = 'cmt-test-page'

let app: FastifyInstance
const sids: Record<string, string> = {}
const cookie = (who: string) => `${SESSION_COOKIE}=${sids[who]}`
const H = (who: string) => ({ host: 'dev.localhost', cookie: cookie(who) })

const grant = (sub: string, relation: string) => ({ user: `user:${sub}`, relation, object: `page:${PAGE}` })
const fgaFixture = [
  { user: `tenant:${TENANT}`, relation: 'tenant', object: `space:${SPACE}` }, // tenant admin gets space admin, then page comment/view
  { user: `space:${SPACE}`, relation: 'space', object: `page:${PAGE}` },
  grant('cmt-author', 'comment_direct'), // implies view. `comment` is computed, so write the leaf.
  grant('cmt-viewer', 'view_direct'), // view is computed, so write the view_direct leaf
  // All are tenant members, including the stranger, who is a member without page view.
  ...memberTuples(TENANT, ['cmt-author', 'cmt-viewer', 'cmt-outsider', 'cmt-stranger']),
]

beforeAll(async () => {
  // The outbox needs a base URL to build links.
  process.env.WKS_PUBLIC_BASE_URL ??= 'http://comments-test.test'
  app = await buildApp()
  await app.ready()
  // The admin pool bypasses RLS for fixture inserts.
  await admin`INSERT INTO spaces (id, tenant_id, name) VALUES (${SPACE}, ${TENANT}, 'Comments Test Space') ON CONFLICT (id) DO NOTHING`
  await admin`INSERT INTO pages (id, tenant_id, space_id, title) VALUES (${PAGE}, ${TENANT}, ${SPACE}, 'Comments Test') ON CONFLICT (id) DO NOTHING`
  // Member rows with email for @mentions. cmt-outsider has no page grant.
  await admin`INSERT INTO members (tenant_id, sub, email, display_name, role) VALUES
    (${TENANT}, 'cmt-author', 'author@x.test', 'Comment Author', 'member'),
    (${TENANT}, 'cmt-viewer', 'viewer@x.test', 'Comment Viewer', 'member'),
    (${TENANT}, 'cmt-outsider', 'outsider@x.test', 'Outsider', 'member')
    ON CONFLICT (tenant_id, sub) DO NOTHING`
  for (const who of ['author', 'viewer', 'stranger', 'admin']) {
    sids[who] = await createSession(valkey, { tenantId: TENANT, sub: who === 'admin' ? 'dev-user' : `cmt-${who}`, role: who === 'admin' ? 'admin' : 'member' })
  }
  await writeTuples(fgaClient, fgaFixture)
})

afterAll(async () => {
  await app.close()
  await deleteTuples(fgaClient, fgaFixture).catch(() => {})
  await admin`DELETE FROM comments WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM comment_threads WHERE tenant_id = ${TENANT}`.catch(() => {})
  await admin`DELETE FROM members WHERE tenant_id = ${TENANT} AND sub LIKE 'cmt-%'`.catch(() => {})
  await admin`DELETE FROM email_outbox WHERE member_sub LIKE 'cmt-%'`.catch(() => {})
  await admin`DELETE FROM pages WHERE id = ${PAGE}`.catch(() => {})
  await admin`DELETE FROM spaces WHERE id = ${SPACE}`.catch(() => {})
  await admin.end()
  await valkey.quit()
  await pool.end()
})

const post = (who: string, url: string, payload?: unknown) =>
  app.inject({ method: 'POST', url, headers: H(who), payload: payload as object })
const get = (who: string, url: string) => app.inject({ method: 'GET', url, headers: H(who) })

describe('comment authz matrix', () => {
  it('a user without page view gets 404', async () => {
    expect((await get('stranger', `/pages/${PAGE}/comments`)).statusCode).toBe(404)
    expect((await post('stranger', `/pages/${PAGE}/comments`, { body: 'hi' })).statusCode).toBe(404)
  })

  it('a viewer can read comments but cannot create them (needs comment capability)', async () => {
    expect((await get('viewer', `/pages/${PAGE}/comments`)).statusCode).toBe(200)
    expect((await post('viewer', `/pages/${PAGE}/comments`, { body: 'hi' })).statusCode).toBe(403)
  })

  // canComment decides whether the UI shows the comment composer.
  it('getPage.canComment is true for commenters and false for viewers', async () => {
    const commenter = await get('author', `/pages/${PAGE}`)
    expect(commenter.statusCode).toBe(200)
    expect((commenter.json() as { canComment: boolean }).canComment).toBe(true) // commenter
    const viewer = await get('viewer', `/pages/${PAGE}`)
    expect(viewer.statusCode).toBe(200)
    expect((viewer.json() as { canComment: boolean }).canComment).toBe(false) // view-only
  })

  it('a commenter creates a thread that viewers and the author then see', async () => {
    const res = await post('author', `/pages/${PAGE}/comments`, { body: 'first comment' })
    expect(res.statusCode).toBe(201)
    const list = await get('viewer', `/pages/${PAGE}/comments`)
    const threads = list.json().threads as { id: string; comments: { body: string }[] }[]
    expect(threads.some((t) => t.comments.some((c) => c.body === 'first comment'))).toBe(true)
  })
})

describe('replies, edit, delete, resolve', () => {
  let threadId: string
  let commentId: string
  beforeAll(async () => {
    const t = await post('author', `/pages/${PAGE}/comments`, { body: 'thread root' })
    threadId = t.json().threadId
    const r = await post('author', `/comments/threads/${threadId}/comments`, { body: 'a reply' })
    commentId = r.json().commentId
  })

  it('edit is author-only', async () => {
    expect((await app.inject({ method: 'PATCH', url: `/comments/${commentId}`, headers: H('author'), payload: { body: 'edited' } })).statusCode).toBe(200)
    // not even an admin
    expect((await app.inject({ method: 'PATCH', url: `/comments/${commentId}`, headers: H('admin'), payload: { body: 'nope' } })).statusCode).toBe(403)
  })

  it('only the author or an admin can delete a comment', async () => {
    expect((await app.inject({ method: 'DELETE', url: `/comments/${commentId}`, headers: H('viewer') })).statusCode).toBe(403)
    expect((await app.inject({ method: 'DELETE', url: `/comments/${commentId}`, headers: H('admin') })).statusCode).toBe(204)
    const threads = (await get('author', `/pages/${PAGE}/comments`)).json().threads as { id: string; comments: { id: string }[] }[]
    expect(threads.find((t) => t.id === threadId)?.comments.some((c) => c.id === commentId)).toBeFalsy()
  })

  it('resolve/reopen requires comment capability and records the resolver', async () => {
    expect((await post('viewer', `/comments/threads/${threadId}/resolve`)).statusCode).toBe(403) // viewer lacks comment
    expect((await post('author', `/comments/threads/${threadId}/resolve`)).statusCode).toBe(200)
    let t = (await get('author', `/pages/${PAGE}/comments`)).json().threads.find((x: { id: string }) => x.id === threadId)
    expect(t.status).toBe('resolved')
    expect(t.resolvedBy).toBe('cmt-author')
    expect((await post('author', `/comments/threads/${threadId}/reopen`)).statusCode).toBe(200)
    t = (await get('author', `/pages/${PAGE}/comments`)).json().threads.find((x: { id: string }) => x.id === threadId)
    expect(t.status).toBe('open')
  })
})

describe('tenant isolation', () => {
  it("comments on tenant_dev's page are not reachable from another tenant's host", async () => {
    // acme-admin is an acme member, so authentication passes and the 404 comes from the cross-tenant page check.
    await ensureMembers('tenant_acme', ['acme-admin'])
    const acmeSid = await createSession(valkey, { tenantId: 'tenant_acme', sub: 'acme-admin' })
    const res = await app.inject({ method: 'GET', url: `/pages/${PAGE}/comments`, headers: { host: 'acme.localhost', cookie: `${SESSION_COOKIE}=${acmeSid}` } })
    expect(res.statusCode).toBe(404)
  })
})

describe('@mention with a directory scoped to page viewers and best-effort notification', () => {
  // The test stack may run Mailpit on another port. Defaults to the dev port.
  const MAILPIT = process.env.MAILPIT_API_URL ?? 'http://localhost:8025/api/v1'
  const clearMail = () => fetch(`${MAILPIT}/messages`, { method: 'DELETE' })
  async function mailedTo(addr: string, windowMs = 1500): Promise<boolean> {
    for (let i = 0; i < windowMs / 100; i++) {
      const r = await fetch(`${MAILPIT}/messages`)
      if (r.ok) {
        const body = (await r.json()) as { messages: { To: { Address: string }[] }[] }
        if (body.messages.some((m) => m.To.some((t) => t.Address === addr))) return true
      }
      await new Promise((res) => setTimeout(res, 100))
    }
    return false
  }

  it('the directory lists page viewers with only sub, memberId and displayName', async () => {
    const res = await get('author', `/pages/${PAGE}/mentionable`)
    expect(res.statusCode).toBe(200)
    const members = res.json().members as { sub: string; displayName: string }[]
    const subs = members.map((m) => m.sub)
    expect(subs).toContain('cmt-author')
    expect(subs).toContain('cmt-viewer')
    expect(subs).not.toContain('cmt-outsider') // a member, but cannot view the page
    // No email or role. Body mentions link to the opaque members.id.
    expect(Object.keys(members[0]!).sort()).toEqual(['displayName', 'memberId', 'sub'])
  })

  it('a non-commenter cannot read the mention directory', async () => {
    expect((await get('viewer', `/pages/${PAGE}/mentionable`)).statusCode).toBe(403)
  })

  // Mention mail goes through the email outbox, so the test makes the row due and drains it.
  it('emails a mentioned page viewer through the outbox', async () => {
    await clearMail()
    const r = await post('author', `/pages/${PAGE}/comments`, { body: 'hey @viewer', mentions: ['cmt-viewer'] })
    expect(r.statusCode).toBe(201)
    await admin`UPDATE email_outbox SET next_attempt_at = now() - interval '1 second' WHERE member_sub = 'cmt-viewer'`
    await drainEmailOutbox({ fallback: app.email, batch: 50 })
    expect(await mailedTo('viewer@x.test')).toBe(true)
  })

  it('does not notify a mentioned member who cannot view the page', async () => {
    await clearMail()
    const r = await post('author', `/pages/${PAGE}/comments`, { body: 'hey @outsider', mentions: ['cmt-outsider'] })
    expect(r.statusCode).toBe(201) // the comment is still created
    await admin`UPDATE email_outbox SET next_attempt_at = now() - interval '1 second' WHERE member_sub = 'cmt-outsider'`
    await drainEmailOutbox({ fallback: app.email, batch: 50 })
    expect(await mailedTo('outsider@x.test')).toBe(false) // but no notification is sent
  })
})
