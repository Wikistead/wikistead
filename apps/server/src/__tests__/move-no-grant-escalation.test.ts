// A move re-points page#parent, so grants on the new ancestors cascade onto the subtree. Widening access
// that way needs `manage` on the page.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { check, fgaClient } from '@wikistead/authz'
import type { Capability } from '@wikistead/types'
import { mcpFixture, type McpFixture } from './helpers/mcp-fixture.js'

let f: McpFixture
let owner: string // space creator = space manager
let editor: string // space editor without manage
let colleague: string // another space editor
let spaceId: string
let otherSpace: string

beforeAll(async () => {
  f = await mcpFixture('tmoveescmove')
  owner = await f.member('Owner')
  editor = await f.member('Editor')
  colleague = await f.member('Colleague')
  spaceId = await f.space(owner)
  otherSpace = await f.space(owner, 'Other')
  await f.grant([
    { user: `user:${editor}`, relation: 'editor_member', object: `space:${spaceId}` },
    { user: `user:${colleague}`, relation: 'editor_member', object: `space:${spaceId}` },
    { user: `user:${editor}`, relation: 'editor_member', object: `space:${otherSpace}` },
  ])
}, 60_000)
afterAll(async () => { await f?.close() }, 60_000)

const parentOf = async (id: string) => (await f.admin<{ parent_id: string | null }[]>`SELECT parent_id FROM pages WHERE id = ${id}`)[0]!.parent_id
const can = (sub: string, rel: Capability, id: string) => check(fgaClient, `user:${sub}`, rel, { type: 'page', id })
const ADMIN_VERBS = ['manage', 'delete', 'share', 'settings'] as const

describe('a move cannot grant rights the mover could not grant', () => {
  it('an editor moving a published page under their own page is refused', async () => {
    const victim = await f.page(owner, spaceId, 'Victim', { published: 'v' })
    const mine = await f.page(editor, spaceId, 'Mine', { published: 'm' })
    for (const v of ADMIN_VERBS) expect(await can(editor, v, victim), v).toBe(false)

    const r = await f.http(editor, 'PATCH', `/pages/${victim}/move`, { parentId: mine })
    expect(r.status).toBe(403)
    expect(await parentOf(victim)).toBeNull()
    for (const v of ADMIN_VERBS) expect(await can(editor, v, victim), v).toBe(false)
    expect((await f.http(editor, 'POST', `/pages/${victim}/private`)).status).toBe(403)
    expect((await f.http(editor, 'POST', `/pages/${victim}/access`, { grantee: `user:${editor}`, relation: 'manage' })).status).toBe(403)
  })

  it('the refusal matches the other forbidden-move response', async () => {
    const victim = await f.page(owner, spaceId, 'Victim2', { published: 'v' })
    const mine = await f.page(editor, spaceId, 'Mine2', { published: 'm' })
    const privFolder = await f.page(owner, spaceId, 'Private folder', { published: 'p' })
    expect((await f.http(owner, 'POST', `/pages/${privFolder}/private`)).status).toBe(204)
    await f.grant([{ user: `user:${editor}`, relation: 'view_direct', object: `page:${privFolder}` }])
    const escalation = await f.http(editor, 'PATCH', `/pages/${victim}/move`, { parentId: mine })
    const privatise = await f.http(editor, 'PATCH', `/pages/${victim}/move`, { parentId: privFolder })
    expect(privatise.status).toBe(403)
    expect(escalation).toEqual(privatise)
  })

  it('a move that would give a colleague manage is refused', async () => {
    const victim = await f.page(owner, spaceId, 'Victim3', { published: 'v' })
    const theirs = await f.page(colleague, spaceId, 'Theirs', { published: 't' })
    const r = await f.http(editor, 'PATCH', `/pages/${victim}/move`, { parentId: theirs })
    expect(r.status).toBe(403)
    expect(await parentOf(victim)).toBeNull()
    expect(await can(colleague, 'manage', victim)).toBe(false)
  })

  it('a member grant on the destination chain counts', async () => {
    const victim = await f.page(owner, spaceId, 'Victim4', { published: 'v' })
    const mine = await f.page(editor, spaceId, 'Mine4', { published: 'm' })
    // an edit grant to someone else also widens access
    const folder = await f.page(editor, spaceId, 'Shared folder', { published: 'f' })
    await f.grant([{ user: `user:${colleague}`, relation: 'edit_direct', object: `page:${folder}` }])
    // the same widening is fine for a page the mover manages (they could grant it directly)
    expect((await f.http(editor, 'PATCH', `/pages/${mine}/move`, { parentId: folder })).status).toBe(200)
    const r = await f.http(editor, 'PATCH', `/pages/${victim}/move`, { parentId: folder })
    expect(r.status).toBe(403)
  })

  it('an editor can move their own pages among their own pages', async () => {
    const a = await f.page(editor, spaceId, 'A', { published: 'a' })
    const b = await f.page(editor, spaceId, 'B', { published: 'b' })
    const r = await f.http(editor, 'PATCH', `/pages/${b}/move`, { parentId: a })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await parentOf(b)).toBe(a)
  })

  it('an editor can move a page when nobody gains access', async () => {
    // out from the creator's folder to the top level: the chain only loses grants
    const folder = await f.page(owner, spaceId, 'Owner folder', { published: 'f' })
    const child = await f.page(owner, spaceId, 'Child', { published: 'c', parentId: folder })
    const sibling = await f.page(owner, spaceId, 'Sibling', { published: 's', parentId: folder })
    expect(await can(editor, 'manage', child)).toBe(false)
    // reorder inside the same parent: the chain is unchanged
    const reorder = await f.http(editor, 'PATCH', `/pages/${child}/move`, { afterId: sibling })
    expect(reorder.status, JSON.stringify(reorder.body)).toBe(200)
    // under a sibling by the same creator: only adds the owner, who already manages it
    const under = await f.http(editor, 'PATCH', `/pages/${child}/move`, { parentId: sibling })
    expect(under.status, JSON.stringify(under.body)).toBe(200)
    expect(await parentOf(child)).toBe(sibling)
    const out = await f.http(editor, 'PATCH', `/pages/${child}/move`, { parentId: null })
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    expect(await parentOf(child)).toBeNull()
  })

  it('grants the origin chain already confers do not count', async () => {
    const reviewer = await f.member('Reviewer')
    const from = await f.page(owner, spaceId, 'From', { published: 'f' })
    const to = await f.page(owner, spaceId, 'To', { published: 't' })
    const toNarrower = await f.page(owner, spaceId, 'To narrower', { published: 'n' })
    await f.grant([
      { user: `user:${reviewer}`, relation: 'edit_direct', object: `page:${from}` },
      { user: `user:${reviewer}`, relation: 'edit_direct', object: `page:${to}` },
      { user: `user:${colleague}`, relation: 'manage_direct', object: `page:${from}` },
      { user: `user:${colleague}`, relation: 'edit_direct', object: `page:${toNarrower}` },
    ])
    const a = await f.page(owner, spaceId, 'Moved A', { published: 'a', parentId: from })
    const b = await f.page(owner, spaceId, 'Moved B', { published: 'b', parentId: from })
    expect(await can(editor, 'manage', a)).toBe(false)
    // the destination adds an edit_direct for the same member, which the origin chain already confers
    const same = await f.http(editor, 'PATCH', `/pages/${a}/move`, { parentId: to })
    expect(same.status, JSON.stringify(same.body)).toBe(200)
    expect(await parentOf(a)).toBe(to)
    // the destination adds the colleague's edit_direct, while the origin chain gives the colleague manage (its superset)
    const covered = await f.http(editor, 'PATCH', `/pages/${b}/move`, { parentId: toNarrower })
    expect(covered.status, JSON.stringify(covered.body)).toBe(200)
    expect(await parentOf(b)).toBe(toNarrower)
  })

  it('a space manager can move anything in the space', async () => {
    const victim = await f.page(colleague, spaceId, 'Colleague page', { published: 'v' })
    const mine = await f.page(editor, spaceId, 'Editor page', { published: 'm' })
    const r = await f.http(owner, 'PATCH', `/pages/${victim}/move`, { parentId: mine })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await parentOf(victim)).toBe(mine)
  })

  it('cross-space moves need manage on the page and edit on the destination', async () => {
    const victim = await f.page(owner, spaceId, 'Victim5', { published: 'v' })
    expect((await f.http(editor, 'PATCH', `/pages/${victim}/move`, { spaceId: otherSpace })).status).toBe(403)
    const own = await f.page(editor, spaceId, 'Own5', { published: 'o' })
    expect((await f.http(editor, 'PATCH', `/pages/${own}/move`, { spaceId: otherSpace })).status).toBe(200)
  })
})

describe('cross-tenant moves', () => {
  let g: McpFixture
  beforeAll(async () => { g = await mcpFixture('tmoveescother') }, 60_000)
  afterAll(async () => { await g?.close() }, 60_000)

  it("another tenant's member gets 404", async () => {
    const victim = await f.page(owner, spaceId, 'Victim6', { published: 'v' })
    const outsider = await g.member('Outsider')
    const res = await g.app.inject({
      method: 'PATCH', url: `/v1/pages/${victim}/move`,
      headers: { host: g.tenant.H.host, authorization: `Bearer ${await g.key(outsider)}`, 'content-type': 'application/json' },
      payload: { parentId: null },
    })
    expect(res.statusCode).toBe(404)
    expect(await parentOf(victim)).toBeNull()
  })
})
