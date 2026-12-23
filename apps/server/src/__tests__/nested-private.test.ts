// Direct grants and private flow down the parent chain. Public and space access do not, and `restricted`
// applies to one page only.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import postgres from 'postgres'
import { fgaClient, check, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver, buildSearchDoc } from '../search/index.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import { createPage, deletePage, setPagePrivate, movePage } from '../routes/pages.js'
import type { Tenant } from '@wikistead/types'

const now = () => new Date().toISOString()
const page = (id: string) => ({ type: 'page' as const, id })

// Model semantics on a synthetic tree of parent tuples: P → M → L under a space.
describe('DSL cascade semantics', () => {
  const S = 'space:nestedpriv'
  const P = 'page:nestedpriv_root'
  const M = 'page:nestedpriv_mid'
  const L = 'page:nestedpriv_leaf'
  const SIB = 'page:nestedpriv_sibling' // a second child of P
  // All pages are published here because folder grants only reach published pages.
  // The published marker is a pair so it covers both users and share links.
  const publishedMarkers = (obj: string) => [
    { user: 'user:*', relation: 'published', object: obj },
    { user: 'share_link:*', relation: 'published', object: obj },
  ]
  const skeleton = [
    { user: 'user:nested-manager', relation: 'manager', object: S },
    { user: S, relation: 'space', object: P },
    { user: S, relation: 'space', object: M },
    { user: S, relation: 'space', object: L },
    { user: S, relation: 'space', object: SIB },
    { user: P, relation: 'parent', object: M },
    { user: M, relation: 'parent', object: L },
    { user: P, relation: 'parent', object: SIB },
    ...publishedMarkers(P), ...publishedMarkers(M), ...publishedMarkers(L), ...publishedMarkers(SIB),
  ]
  beforeAll(async () => { await writeTuples(fgaClient, skeleton) }, 60_000)
  afterAll(async () => { for (const t of skeleton) await deleteTuples(fgaClient, [t]).catch(() => {}) }, 60_000)

  describe('direct grants cascade down the parent chain', () => {
    const alice = (rel: string, obj: string) => ({ user: 'user:nested-alice', relation: rel, object: obj })
    const clean = async () => {
      for (const o of [P, M, L, SIB]) for (const r of ['view_direct', 'edit_direct', 'manage_direct', 'restricted', 'private'])
        await deleteTuples(fgaClient, [{ user: 'user:nested-alice', relation: r, object: o }]).catch(() => {})
      await deleteTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: P }]).catch(() => {})
    }
    beforeEach(clean); afterEach(clean)

    it('a view_direct grant on the root reaches child and grandchild', async () => {
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_leaf'))).toBe(false) // no access
      await writeTuples(fgaClient, [alice('view_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_root'))).toBe(true)
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(true) // one level down
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_leaf'))).toBe(true) // two levels down
    })

    it('an edit_direct grant on the root cascades edit to the whole subtree', async () => {
      await writeTuples(fgaClient, [alice('edit_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_mid'))).toBe(true)
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_leaf'))).toBe(true)
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_leaf'))).toBe(true) // edit implies view
    })

    it('a manage_direct grant on the root cascades manage down the chain', async () => {
      await writeTuples(fgaClient, [alice('manage_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'manage', page('nestedpriv_mid'))).toBe(true)
      expect(await check(fgaClient, 'user:nested-alice', 'manage', page('nestedpriv_leaf'))).toBe(true)
    })

    it('a grant on the middle reaches the leaf but not the root or a sibling', async () => {
      await writeTuples(fgaClient, [alice('view_direct', M)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_leaf'))).toBe(true) // below M
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_root'))).toBe(false) // above M
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_sibling'))).toBe(false) // not under M
    })

    it('public access does not cascade to children', async () => {
      await writeTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: P }])
      expect(await check(fgaClient, 'user:nested-nobody', 'view', page('nestedpriv_root'))).toBe(true) // root is public
      expect(await check(fgaClient, 'user:nested-nobody', 'view', page('nestedpriv_mid'))).toBe(false) // child is not
      expect(await check(fgaClient, 'user:nested-nobody', 'view', page('nestedpriv_leaf'))).toBe(false)
    })
  })

  describe('private cascades down', () => {
    const privMarker = (obj: string) => [
      { user: 'user:*', relation: 'private', object: obj },
      { user: 'share_link:*', relation: 'private', object: obj },
    ]
    const clean = async () => {
      for (const o of [P, M, L]) for (const t of privMarker(o)) await deleteTuples(fgaClient, [t]).catch(() => {})
    }
    beforeEach(clean); afterEach(clean)

    it('private on the root cuts space inheritance for the whole subtree', async () => {
      expect(await check(fgaClient, 'user:nested-manager', 'view', page('nestedpriv_root'))).toBe(true)
      expect(await check(fgaClient, 'user:nested-manager', 'view', page('nestedpriv_leaf'))).toBe(true)
      await writeTuples(fgaClient, privMarker(P)) // only the root is marked
      // `private from parent` reaches mid and leaf
      expect(await check(fgaClient, 'user:nested-manager', 'view', page('nestedpriv_root'))).toBe(false)
      expect(await check(fgaClient, 'user:nested-manager', 'view', page('nestedpriv_mid'))).toBe(false) // inherited private
      expect(await check(fgaClient, 'user:nested-manager', 'view', page('nestedpriv_leaf'))).toBe(false)
      expect(await check(fgaClient, 'user:nested-manager', 'edit', page('nestedpriv_leaf'))).toBe(false)
      expect(await check(fgaClient, 'user:nested-manager', 'manage', page('nestedpriv_leaf'))).toBe(false)
    })

    it('the write/search probe sees inherited private on a child', async () => {
      await writeTuples(fgaClient, privMarker(P))
      // The write and search paths detect effective privacy by checking `private` for a probe user.
      expect(await checkRelation(fgaClient, 'user:__probe__', 'private', page('nestedpriv_leaf'))).toBe(true)
      expect(await checkRelation(fgaClient, 'user:__probe__', 'private', page('nestedpriv_sibling'))).toBe(true)
    })

    it('a private child keeps an explicit direct grant (allow list survives inherited private)', async () => {
      await writeTuples(fgaClient, [...privMarker(P), { user: 'user:nested-allowed', relation: 'view_direct', object: L }])
      try {
        expect(await check(fgaClient, 'user:nested-allowed', 'view', page('nestedpriv_leaf'))).toBe(true) // explicit grant survives
        expect(await check(fgaClient, 'user:nested-manager', 'view', page('nestedpriv_leaf'))).toBe(false) // space path is still cut
      } finally {
        await deleteTuples(fgaClient, [{ user: 'user:nested-allowed', relation: 'view_direct', object: L }]).catch(() => {})
      }
    })
  })

  describe('restricted applies per page and overrides inherited grants', () => {
    const alice = (rel: string, obj: string) => ({ user: 'user:nested-alice', relation: rel, object: obj })
    const clean = async () => {
      for (const o of [P, M, L]) for (const r of ['view_direct', 'edit_direct', 'manage_direct', 'restricted'])
        await deleteTuples(fgaClient, [{ user: 'user:nested-alice', relation: r, object: o }]).catch(() => {})
    }
    beforeEach(clean); afterEach(clean)

    it('restrict on a child overrides a grant inherited from the root', async () => {
      await writeTuples(fgaClient, [alice('view_direct', P), alice('restricted', M)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_root'))).toBe(true) // granted at root
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(false) // restricted here
      // restricted is not inherited, so the leaf keeps the root grant
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_leaf'))).toBe(true)
    })

    it('restrict also overrides an inherited edit grant', async () => {
      await writeTuples(fgaClient, [alice('edit_direct', P), alice('restricted', M)])
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_mid'))).toBe(false) // edit denied at mid
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_leaf'))).toBe(true) // still inherited below
    })

    it('a restricted manager can still edit', async () => {
      // `edit: manage or edit_permitted`, and restrict does not subtract from manage
      await writeTuples(fgaClient, [alice('manage_direct', M), alice('restricted', M)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(false) // view is denied
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_mid'))).toBe(true) // manage keeps edit
    })
  })

  describe('share_link (folder link) cascades and single-tuple revoke', () => {
    const LINK = 'share_link:nested-folder'
    const clean = async () => {
      for (const o of [P, M, L]) for (const r of ['view_direct', 'edit_direct', 'restricted'])
        await deleteTuples(fgaClient, [{ user: LINK, relation: r, object: o }]).catch(() => {})
    }
    beforeEach(clean); afterEach(clean)

    it('a view link on the folder root reaches every descendant', async () => {
      await writeTuples(fgaClient, [{ user: LINK, relation: 'view_direct', object: P }])
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_mid'), { current_time: now() })).toBe(true)
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_leaf'), { current_time: now() })).toBe(true)
    })

    it('deleting the folder link tuple revokes the whole subtree', async () => {
      const t = { user: LINK, relation: 'view_direct', object: P }
      await writeTuples(fgaClient, [t])
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_leaf'), { current_time: now() })).toBe(true)
      await deleteTuples(fgaClient, [t])
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_leaf'), { current_time: now() })).toBe(false)
    })

    it('restricted excludes a folder-link guest from one child (share_link deny list)', async () => {
      await writeTuples(fgaClient, [
        { user: LINK, relation: 'view_direct', object: P },
        { user: LINK, relation: 'restricted', object: M },
      ])
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_root'), { current_time: now() })).toBe(true)
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_mid'), { current_time: now() })).toBe(false) // denied
      expect(await check(fgaClient, LINK, 'view', page('nestedpriv_leaf'), { current_time: now() })).toBe(true) // still allowed below
    })
  })

  // Folder grants are `*_from_parent and published`: a draft stays creator-only. The parent walk itself is
  // not gated, so a grant still reaches a published page below a draft.
  describe('folder grants reach published children only', () => {
    const alice = (rel: string, obj: string) => ({ user: 'user:nested-alice', relation: rel, object: obj })
    const pub = (obj: string) => [
      { user: 'user:*', relation: 'published', object: obj },
      { user: 'share_link:*', relation: 'published', object: obj },
    ]
    const clean = async () => {
      for (const o of [P, M, L]) {
        for (const r of ['view_direct', 'edit_direct'])
          await deleteTuples(fgaClient, [{ user: 'user:nested-alice', relation: r, object: o }]).catch(() => {})
        for (const t of pub(o)) await deleteTuples(fgaClient, [t]).catch(() => {})
      }
    }
    // These tests set the published markers themselves. The usual ones are restored afterwards.
    beforeEach(async () => { await clean(); for (const o of [P, M, L]) for (const t of pub(o)) await deleteTuples(fgaClient, [t]).catch(() => {}) })
    afterEach(async () => { await clean(); await writeTuples(fgaClient, [...pub(P), ...pub(M), ...pub(L)]) })

    it('a folder grant does not reach a draft child', async () => {
      await writeTuples(fgaClient, [...pub(P), alice('view_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_root'))).toBe(true) // P is published and granted
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(false) // M is a draft
    })

    it('publishing the draft child applies the inherited grant', async () => {
      await writeTuples(fgaClient, [...pub(P), alice('view_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(false) // draft
      await writeTuples(fgaClient, pub(M))
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(true)
    })

    it('a grant passes through a draft to a published grandchild', async () => {
      await writeTuples(fgaClient, [...pub(P), ...pub(L), alice('view_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_mid'))).toBe(false) // draft in the middle
      expect(await check(fgaClient, 'user:nested-alice', 'view', page('nestedpriv_leaf'))).toBe(true) // published leaf inherits
    })

    it('a folder edit grant does not reach a draft child', async () => {
      await writeTuples(fgaClient, [...pub(P), alice('edit_direct', P)])
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_mid'))).toBe(false) // draft
      await writeTuples(fgaClient, pub(M))
      expect(await check(fgaClient, 'user:nested-alice', 'edit', page('nestedpriv_mid'))).toBe(true) // published
    })

    it('a folder share link does not reach a draft child', async () => {
      // The marker pair includes share_link:* so link guests are gated the same way as members.
      const LINK = 'share_link:nested-draftgate'
      const t = { user: LINK, relation: 'view_direct', object: P }
      try {
        await writeTuples(fgaClient, [...pub(P), t])
        expect(await check(fgaClient, LINK, 'view', page('nestedpriv_root'), { current_time: now() })).toBe(true)
        expect(await check(fgaClient, LINK, 'view', page('nestedpriv_mid'), { current_time: now() })).toBe(false) // draft
        await writeTuples(fgaClient, pub(M))
        expect(await check(fgaClient, LINK, 'view', page('nestedpriv_mid'), { current_time: now() })).toBe(true) // published
      } finally {
        await deleteTuples(fgaClient, [t]).catch(() => {})
      }
    })

    it('private cascades to a draft child', async () => {
      // Only grants are gated on published. private just removes access, so it applies to drafts too.
      const markers = [
        { user: 'user:*', relation: 'private', object: P },
        { user: 'share_link:*', relation: 'private', object: P },
      ]
      try {
        await writeTuples(fgaClient, [...pub(P), ...markers]) // M stays a draft
        expect(await checkRelation(fgaClient, 'user:__p__', 'private', page('nestedpriv_mid'))).toBe(true) // draft inherits private
      } finally {
        for (const m of markers) await deleteTuples(fgaClient, [m]).catch(() => {})
      }
    })
  })
})

// Write boundary and search. The model cannot subtract a direct public grant, so setPagePrivate and
// movePage strip it across the subtree, and the search index reflects inherited private.
describe('write boundary + search (product)', () => {
  const driver = new LogicalSearchDriver()
  const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)
  let tenant: Tenant
  let db: TenantDb
  let spaceId: string
  const ids: string[] = []

  async function mkPage(title: string, parentId?: string): Promise<string> {
    const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
    ids.push(p.id)
    return p.id
  }

  beforeAll(async () => {
    const registry = new TenantRegistry(pool)
    tenant = (await registry.findBySlug('dev'))!
    db = await acquireTenantDb(tenant)
    const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'nested-private-space' })
    spaceId = space.id
  }, 60_000)

  afterAll(async () => {
    for (const id of ids.reverse()) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
    await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
    await db.release()
    await pool.end()
    await adminPool.end()
  }, 60_000)

  it('setPagePrivate on a folder cuts the whole subtree from space members', async () => {
    const root = await mkPage('Folder Root')
    const child = await mkPage('Folder Child', root)
    const grandchild = await mkPage('Folder Grandchild', child)
    // createPage leaves a draft with no page#space link, so simulate publishing so members inherit view.
    const spaceLinks = [root, child, grandchild].map((id) => ({ user: `space:${spaceId}`, relation: 'space', object: `page:${id}` }))
    // a space member (grant view on the space) can view all three before privatization.
    await writeTuples(fgaClient, [...spaceLinks, { user: 'user:nested-member', relation: 'viewer', object: `space:${spaceId}` }])
    try {
      expect(await check(fgaClient, 'user:nested-member', 'view', page(grandchild))).toBe(true)
      await setPagePrivate(db, fgaClient, driver, { pageId: root, userId: 'dev-user', tenantId: tenant.id })
      // the marker sits on the root only, and `private from parent` carries it to child + grandchild.
      expect(await checkRelation(fgaClient, 'user:__p__', 'private', page(child))).toBe(true)
      expect(await checkRelation(fgaClient, 'user:__p__', 'private', page(grandchild))).toBe(true)
      expect(await check(fgaClient, 'user:nested-member', 'view', page(grandchild))).toBe(false) // space member cut
      expect(await check(fgaClient, 'user:dev-user', 'view', page(grandchild))).toBe(true) // the creator keeps access
    } finally {
      await deleteTuples(fgaClient, [...spaceLinks, { user: 'user:nested-member', relation: 'viewer', object: `space:${spaceId}` }]).catch(() => {})
    }
  })

  it('moving a public page under a private folder strips its public grant', async () => {
    const privRoot = await mkPage('Private Root')
    await setPagePrivate(db, fgaClient, driver, { pageId: privRoot, userId: 'dev-user', tenantId: tenant.id })
    const pub = await mkPage('Public Page') // top-level, made public
    await writeTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: `page:${pub}` }])
    expect(await check(fgaClient, 'user:nested-anon', 'view', page(pub))).toBe(true) // public before the move
    // Moving it under the private folder must strip the user:* grant.
    await movePage(db, fgaClient, driver, { pageId: pub, parentId: privRoot, afterId: null, userId: 'dev-user' })
    expect(await check(fgaClient, 'user:nested-anon', 'view', page(pub))).toBe(false) // public grant stripped
    expect(await checkRelation(fgaClient, 'user:__p__', 'private', page(pub))).toBe(true) // now inherits private
  })

  it('the search doc of an inherited-private child is not public', async () => {
    const root = await mkPage('Search Root')
    const child = await mkPage('Search Child', root)
    // publish the child + make the subtree public, then privatize the root → child must flip to non-public.
    await adminPool`UPDATE pages SET published_md = ${'child body'}, published_at = now() WHERE id = ${child}`
    await writeTuples(fgaClient, [{ user: 'user:*', relation: 'view_base', object: `page:${child}` }])
    const before = await buildSearchDoc(pool, fgaClient, child, tenant.id)
    expect(before?.isPublic).toBe(true)
    await setPagePrivate(db, fgaClient, driver, { pageId: root, userId: 'dev-user', tenantId: tenant.id })
    const after = await buildSearchDoc(pool, fgaClient, child, tenant.id)
    expect(after?.isPublic).toBe(false) // inherited private overrides the direct grant
  })
})
