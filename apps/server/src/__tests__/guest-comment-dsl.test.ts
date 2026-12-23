import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { fgaClient, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'

const SPACE = 'gcdsl-space', OSPACE = 'gcdsl-ospace'
const PAGE = 'gcdsl-page', OTHER = 'gcdsl-other'
const VLINK = 'gcdsl-vlink'           // a view share link on PAGE
const can = (user: string, rel: string, page = PAGE) => checkRelation(fgaClient, user, rel, { type: 'page', id: page })
const setGuestsOpen = (on: boolean, space = SPACE) =>
  (on ? writeTuples : deleteTuples)(fgaClient, [{ user: 'share_link:*', relation: 'comment_open', object: `space:${space}` }]).catch(() => {})
const setMembersOpen = (on: boolean, space = SPACE) =>
  (on ? writeTuples : deleteTuples)(fgaClient, [{ user: 'user:*', relation: 'comment_open', object: `space:${space}` }]).catch(() => {})

beforeAll(async () => {
  await writeTuples(fgaClient, [
    { user: `space:${SPACE}`, relation: 'space', object: `page:${PAGE}` },   // page ← space (inheritance)
    { user: `space:${OSPACE}`, relation: 'space', object: `page:${OTHER}` },
    { user: `share_link:${VLINK}`, relation: 'view_direct', object: `page:${PAGE}` }, // view link
    { user: 'user:*', relation: 'view_base', object: `page:${PAGE}` },        // PAGE is public-viewable
  ]).catch(() => {})
})
afterEach(async () => { await setGuestsOpen(false); await setMembersOpen(false); await setGuestsOpen(false, OSPACE) })
afterAll(async () => {
  await deleteTuples(fgaClient, [
    { user: `space:${SPACE}`, relation: 'space', object: `page:${PAGE}` },
    { user: `space:${OSPACE}`, relation: 'space', object: `page:${OTHER}` },
    { user: `share_link:${VLINK}`, relation: 'view_direct', object: `page:${PAGE}` },
    { user: 'user:*', relation: 'view_base', object: `page:${PAGE}` },
  ]).catch(() => {})
})

describe('the DSL defines comment as (view_base and comment_open)', () => {
  it('a view link may comment only when comment_open, never edit', async () => {
    expect(await can(`share_link:${VLINK}`, 'view')).toBe(true)
    expect(await can(`share_link:${VLINK}`, 'comment')).toBe(false) // default off: view link alone can't comment
    await setGuestsOpen(true)
    expect(await can(`share_link:${VLINK}`, 'comment')).toBe(true)  // view link + comments open ⇒ can comment
    expect(await can(`share_link:${VLINK}`, 'view')).toBe(true)
    expect(await can(`share_link:${VLINK}`, 'edit')).toBe(false)    // never edit via a view link
  })

  it('comment_open grants nothing on a page in another space', async () => {
    await setGuestsOpen(true)
    // OTHER is in OSPACE, without comment_open or a view link.
    expect(await can(`share_link:${VLINK}`, 'comment', OTHER)).toBe(false)
    expect(await can(`share_link:${VLINK}`, 'view', OTHER)).toBe(false)
  })

  it('the same view link gains comment with comment_open', async () => {
    expect(await can(`share_link:${VLINK}`, 'comment')).toBe(false)
    await setGuestsOpen(true)
    expect(await can(`share_link:${VLINK}`, 'comment')).toBe(true)
  })

  it('turning comment_open off removes comment but keeps view', async () => {
    await setGuestsOpen(true)
    expect(await can(`share_link:${VLINK}`, 'comment')).toBe(true)
    await setGuestsOpen(false)
    expect(await can(`share_link:${VLINK}`, 'comment')).toBe(false)
    expect(await can(`share_link:${VLINK}`, 'view')).toBe(true)     // view does not depend on comment_open
  })

  it('public commenting needs comment_open@user:*, separate from guests', async () => {
    expect(await can('user:*', 'view')).toBe(true)                  // public page: viewable
    expect(await can('user:*', 'comment')).toBe(false)             // default off: not commentable
    await setGuestsOpen(true)                                       // opening to guests does not open to the public
    expect(await can('user:*', 'comment')).toBe(false)
    await setMembersOpen(true)
    expect(await can('user:*', 'comment')).toBe(true)
  })

  it("comment_open is scoped to the space's own pages", async () => {
    await setGuestsOpen(true, SPACE)
    expect(await can(`share_link:${VLINK}`, 'comment', PAGE)).toBe(true)  // PAGE in SPACE ⇒ gated on
    // OTHER is in OSPACE, which is not open.
    expect(await can(`share_link:${VLINK}`, 'comment', OTHER)).toBe(false)
  })
})
