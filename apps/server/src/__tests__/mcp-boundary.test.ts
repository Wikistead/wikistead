import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerNarrowedKeyGate, resetNarrowedKeyGate } from '@wikistead/hooks'
import { mintGuestToken } from '@wikistead/auth'
import { fgaClient } from '@wikistead/authz'
import { createPageComment, memberCommentActor } from '../routes/comments.js'
import { saveTemplate } from '../routes/templates.js'
import { createApiKey } from '../routes/api-keys.js'
import { TOOLS } from '../routes/mcp.js'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

interface Ids { pageId: string; spaceId: string; templateId: string; threadId: string; versionId: string; attachmentId: string; pendingId: string }

// Everything with an id that belongs to one page and its space.
async function fill(on: McpFixture, sub: string, spaceId: string, pageId: string): Promise<Ids> {
  const template = await saveTemplate(on.db, fgaClient, { tenantId: on.tenant.id, userId: sub, fromPageId: pageId, name: 'T', scope: 'personal' })
  const { threadId } = await createPageComment({ db: on.db, fga: fgaClient }, { tenantId: on.tenant.id, pageId, actor: memberCommentActor(sub), body: 'x' })
  const [version] = await on.admin<{ id: string }[]>`SELECT id FROM revisions WHERE page_id = ${pageId}`
  const file = (status: string) => on.admin<{ id: string }[]>`
    INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status)
    VALUES (${on.tenant.id}, ${pageId}, 'f.txt', 'text/plain', ${`${on.tenant.id}/${randomUUID()}`}, ${status}) RETURNING id`
  const [[done], [pending]] = [await file('confirmed'), await file('pending')]
  return { spaceId, pageId, templateId: template.id, threadId, versionId: version!.id, attachmentId: done!.id, pendingId: pending!.id }
}

let f: McpFixture
let other: McpFixture
let owner: string
let reader: string
let hidden: Ids
let hiddenHere: Ids // the same, but its page sits in a space the caller works in: only the page's own gate hides it
let foreign: Ids
let open: Ids
let missing: Ids

beforeAll(async () => {
  f = await mcpFixture('tmcpbound')
  other = await mcpFixture('tmcpother')
  owner = await f.member('Owner')
  reader = await f.member('Reader')
  // A space the user cannot open, with a published page in it.
  const secretSpace = await f.space(owner, 'Secret')
  hidden = await fill(f, owner, secretSpace, await f.page(owner, secretSpace, 'Hidden title', { published: 'hidden body' }))
  // The same thing in another workspace.
  const far = await other.member('Far')
  const farSpace = await other.space(far, 'Far')
  foreign = await fill(other, far, farSpace, await other.page(far, farSpace, 'Foreign title', { published: 'foreign body' }))
  // One the user owns, for arguments that must be valid for the refusal under test to be reached.
  const ownSpace = await f.space(reader, 'Own')
  open = await fill(f, reader, ownSpace, await f.page(reader, ownSpace, 'Own title', { published: 'own body' }))
  await f.grant([{ user: `user:${owner}`, relation: 'editor_member', object: `space:${ownSpace}` }])
  hiddenHere = { ...hidden, pageId: await f.page(owner, ownSpace, 'Hidden draft', { draft: 'hidden words' }) }
  missing = { spaceId: randomUUID(), pageId: randomUUID(), templateId: randomUUID(), threadId: randomUUID(), versionId: randomUUID(), attachmentId: randomUUID(), pendingId: randomUUID() }
}, 90_000)
afterAll(async () => { resetNarrowedKeyGate(); await f?.close(); await other?.close() }, 90_000)

// How to call each tool against one set of ids, one entry per id argument.
type Build = (ids: Ids) => Record<string, unknown>
const CASES: Record<string, Build[]> = {
  get_page: [(i) => ({ pageId: i.pageId }), (i) => ({ pageId: i.pageId, version: 'draft' })],
  diff_page: [(i) => ({ pageId: i.pageId }), (i) => ({ pageId: i.pageId, from: 'published', to: 'published' })],
  list_pages: [(i) => ({ spaceId: i.spaceId }), (i) => ({ spaceId: open.spaceId, parentId: i.pageId })],
  get_backlinks: [(i) => ({ pageId: i.pageId })],
  create_page: [
    (i) => ({ spaceId: i.spaceId, title: 'x' }),
    (i) => ({ spaceId: open.spaceId, parentId: i.pageId }),
    (i) => ({ spaceId: open.spaceId, templateId: i.templateId }),
  ],
  rename_page: [(i) => ({ pageId: i.pageId, title: 'x' })],
  move_page: [
    (i) => ({ pageId: i.pageId, parentId: null }),
    (i) => ({ pageId: open.pageId, parentId: i.pageId }),
    (i) => ({ pageId: open.pageId, afterId: i.pageId }),
    (i) => ({ pageId: open.pageId, spaceId: i.spaceId }),
  ],
  publish_page: [(i) => ({ pageId: i.pageId })],
  edit_body: [(i) => ({ pageId: i.pageId, op: 'append', content: 'x' })],
  list_comments: [(i) => ({ pageId: i.pageId })],
  create_comment: [
    (i) => ({ pageId: i.pageId, body: 'x' }),
    (i) => ({ pageId: i.pageId, threadId: i.threadId, body: 'x' }),
    (i) => ({ pageId: open.pageId, threadId: i.threadId, body: 'x' }),
  ],
  resolve_comment: [
    (i) => ({ pageId: i.pageId, threadId: i.threadId, resolved: true }),
    (i) => ({ pageId: open.pageId, threadId: i.threadId, resolved: true }),
  ],
  search: [(i) => ({ query: 'title', spaceId: i.spaceId })],
  suggest_links: [(i) => ({ pageId: i.pageId })],
  list_versions: [(i) => ({ pageId: i.pageId })],
  restore_version: [
    (i) => ({ pageId: i.pageId, versionId: i.versionId }),
    (i) => ({ pageId: open.pageId, versionId: i.versionId }),
  ],
  trash_page: [(i) => ({ pageId: i.pageId, includeChildren: true })],
  get_attachments: [
    (i) => ({ pageId: i.pageId }),
    (i) => ({ pageId: open.pageId, attachmentId: i.attachmentId }),
  ],
  create_upload: [(i) => ({ pageId: i.pageId, filename: 'f', contentType: 'text/plain', size: 1 })],
  confirm_upload: [(i) => ({ attachmentId: i.pendingId })],
  list_people: [(i) => ({ pageId: i.pageId })],
}

describe('missing, hidden and foreign ids get the same answer', () => {
  it('every tool that takes an id takes part', () => {
    const takesId = TOOLS.filter((t) => Object.keys(t.inputSchema.properties).some((k) => k.endsWith('Id')))
    expect(takesId.length).toBeGreaterThanOrEqual(7)
    for (const t of takesId) {
      const covered = new Set((CASES[t.name] ?? []).flatMap((b) => Object.keys(b(open))))
      for (const key of Object.keys(t.inputSchema.properties).filter((k) => k.endsWith('Id'))) {
        expect(covered.has(key), `${t.name}.${key} has no case`).toBe(true)
      }
    }
  })

  it.each(Object.keys(CASES))('%s', async (name) => {
    for (const build of CASES[name]!) {
      const never = await f.tool(reader, name, build(missing))
      // A search in a space that is not there finds nothing. Every other tool refuses.
      expect(never.isError || never.text === 'no results', never.text).toBe(true)
      expect(never.rpcError).toBeUndefined()
      expect(await f.tool(reader, name, build(hidden)), JSON.stringify(build(hidden))).toEqual(never)
      expect(await f.tool(reader, name, build(hiddenHere)), JSON.stringify(build(hiddenHere))).toEqual(never)
      expect(await f.tool(reader, name, build(foreign)), JSON.stringify(build(foreign))).toEqual(never)
    }
  })
})

describe('credentials /mcp does not take', () => {
  const call = (headers: Record<string, string>) => f.app.inject({
    method: 'POST', url: '/mcp', headers: { host: f.tenant.H.host, 'content-type': 'application/json', ...headers },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })
  it('a share token, a session cookie, a narrowed key and nothing at all are the same 401', async () => {
    const guest = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 600 },
      { tenantId: f.tenant.id, shareLinkId: 'slmcp', resource: { type: 'page', id: open.pageId }, capability: 'edit', anonId: 'anon:1' } as never)
    registerNarrowedKeyGate((r) => r.routePattern !== '/mcp') // the shape of the real table: /mcp has no entry
    const narrowed = await createApiKey(f.db, { tenantId: f.tenant.id, plan: 'pro', ownerUserId: reader, name: 'narrowed', scope: 'write', capabilities: ['view'] })
    const answers = [
      await call({}),
      await call({ authorization: `Bearer ${guest}` }),
      await call({ cookie: 'wks_session=anything' }),
      await call({ authorization: `Bearer ${narrowed.plaintext}` }),
    ]
    for (const r of answers) {
      expect(r.statusCode).toBe(401)
      expect(r.json()).toEqual({ error: 'unauthorized' })
    }
  })
})
