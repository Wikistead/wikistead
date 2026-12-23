import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { mintGuestToken } from '@wikistead/auth'
import { pool } from '../db/pool.js'
import { TenantRegistry } from '../db/registry.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { fgaClient, check, writeTuples, deleteTuples } from '@wikistead/authz'
import { LogicalSearchDriver } from '../search/index.js'
import { buildSearchDoc } from '../search/doc-builder.js'
import { createSpace, deleteSpace } from '../routes/spaces.js'
import {
  createPage, deletePage, getPage, getBacklinks, getListResults,
  trashPage, restorePage, permanentlyDeletePage, listSpaceTrash, sweepExpiredTrash,
} from '../routes/pages.js'
import { buildApp } from '../app.js'
import type { Tenant } from '@wikistead/types'

const driver = new LogicalSearchDriver()
const adminPool = postgres(process.env.DATABASE_ADMIN_URL!)

let tenant: Tenant
let db: TenantDb
let spaceId: string
const ids: string[] = []

async function mkPage(title: string, md: string | null, parentId?: string): Promise<string> {
  const p = await createPage(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user', title, parentId })
  ids.push(p.id)
  if (md !== null) {
    await adminPool`UPDATE pages SET published_md = ${md}, published_at = now() WHERE id = ${p.id}`
  }
  return p.id
}

const trashState = async (id: string) => {
  const [r] = await adminPool<[{ deleted_at: Date | null; deleted_root_id: string | null }?]>`
    SELECT deleted_at, deleted_root_id FROM pages WHERE id = ${id}
  `
  return r ?? null
}

beforeAll(async () => {
  const registry = new TenantRegistry(pool)
  tenant = (await registry.findBySlug('dev'))!
  db = await acquireTenantDb(tenant)
  const space = await createSpace(db, fgaClient, { tenantId: tenant.id, userId: 'dev-user', plan: tenant.plan, name: 'trash-space' })
  spaceId = space.id
}, 60_000)

afterAll(async () => {
  for (const id of ids) await deletePage(db, fgaClient, driver, { pageId: id, userId: 'dev-user' }).catch(() => {})
  await deleteSpace(db, fgaClient, driver, { tenantId: tenant.id, spaceId, userId: 'dev-user' }).catch(() => {})
  await db.release()
  await pool.end()
  await adminPool.end()
}, 60_000)

// Trashed pages return a uniform 404
describe('a trashed page is absent (404)', () => {
  it('members (managers too), link guests and child pages all lose access', async () => {
    const root = await mkPage('T1 Root', 'body')
    const child = await mkPage('T1 Child', 'child body', root)
    const guestGrant = [{ user: 'share_link:t1-link', relation: 'view_direct', object: `page:${root}` }]
    await writeTuples(fgaClient, guestGrant)
    try {
      expect(await check(fgaClient, 'share_link:t1-link', 'view', { type: 'page', id: root })).toBe(true)

      await trashPage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' })

      // the creator loses view too
      await expect(getPage(db, fgaClient, { pageId: root, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
      await expect(getPage(db, fgaClient, { pageId: child, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
      // the guest's grant survives but the marker removes access
      expect(await check(fgaClient, 'share_link:t1-link', 'view', { type: 'page', id: root })).toBe(false)
      // edit and comment are removed. manage stays so the page can be restored or purged
      expect(await check(fgaClient, 'user:dev-user', 'edit', { type: 'page', id: root })).toBe(false)
      expect(await check(fgaClient, 'user:dev-user', 'comment', { type: 'page', id: root })).toBe(false)
      expect(await check(fgaClient, 'user:dev-user', 'manage', { type: 'page', id: root })).toBe(true)
      // both rows share the same root
      expect((await trashState(root))?.deleted_root_id).toBe(root)
      expect((await trashState(child))?.deleted_root_id).toBe(root)
      // trashing again does nothing
      await trashPage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' })
    } finally {
      await deleteTuples(fgaClient, guestGrant).catch(() => {})
      await restorePage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' }).catch(() => {})
    }
  })
})

// Search
describe('the search document is removed on trash and returns on restore', () => {
  it('buildSearchDoc is null while trashed and returns after restore', async () => {
    const p = await mkPage('T2 Searchable', 'searchable body')
    expect(await buildSearchDoc(pool, fgaClient, p, tenant.id)).not.toBeNull()

    await trashPage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' })
    // the doc builder skips trashed rows, so a racing upsert cannot re-add it
    expect(await buildSearchDoc(pool, fgaClient, p, tenant.id)).toBeNull()

    await restorePage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' })
    const doc = await buildSearchDoc(pool, fgaClient, p, tenant.id)
    expect(doc).not.toBeNull()
    expect(doc!.title).toBe('T2 Searchable')
  })
})

// Lists
describe('lists omit a trashed page', () => {
  it('a trashed page vanishes from getBacklinks sources and :::children results', async () => {
    const target = await mkPage('T3 Target', 'target body')
    const linker = await mkPage('T3 Linker', `see [t](/p/${target})\n`)
    const parent = await mkPage('T3 Parent', 'parent body')
    const child = await mkPage('T3 Child', 'child body', parent)

    expect((await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })).map((b) => b.id)).toContain(linker)
    expect((await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:dev-user' })).map((r) => r.id)).toContain(child)

    await trashPage(db, fgaClient, driver, { pageId: linker, userId: 'dev-user' })
    await trashPage(db, fgaClient, driver, { pageId: child, userId: 'dev-user' })
    try {
      expect((await getBacklinks(db, fgaClient, { pageId: target, subject: 'user:dev-user' })).map((b) => b.id)).not.toContain(linker)
      expect((await getListResults(db, fgaClient, { pageId: parent, name: 'children', body: '', subject: 'user:dev-user' })).map((r) => r.id)).not.toContain(child)
    } finally {
      await restorePage(db, fgaClient, driver, { pageId: linker, userId: 'dev-user' }).catch(() => {})
      await restorePage(db, fgaClient, driver, { pageId: child, userId: 'dev-user' }).catch(() => {})
    }
  })
})

// Restore
describe('restore brings access back', () => {
  it('a member grant and a share-link grant work again after restore without rewriting tuples', async () => {
    const p = await mkPage('T4 Shared', 'shared body')
    const grants = [
      { user: 'user:member-t4', relation: 'view_direct', object: `page:${p}` },
      { user: 'share_link:t4-link', relation: 'view_direct', object: `page:${p}` },
    ]
    await writeTuples(fgaClient, grants)
    try {
      await trashPage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' })
      expect(await check(fgaClient, 'user:member-t4', 'view', { type: 'page', id: p })).toBe(false)
      const r = await restorePage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' })
      expect(r.reparented).toBe(false)
      // the original tuples apply again
      expect(await check(fgaClient, 'user:member-t4', 'view', { type: 'page', id: p })).toBe(true)
      expect(await check(fgaClient, 'share_link:t4-link', 'view', { type: 'page', id: p })).toBe(true)
      expect((await trashState(p))?.deleted_at).toBeNull()
    } finally {
      await deleteTuples(fgaClient, grants).catch(() => {})
    }
  })

  it('restoring a root whose parent is still trashed re-parents it to the space root', async () => {
    const parent = await mkPage('T4 Parent', 'p')
    const child = await mkPage('T4 Child', 'c', parent)
    await trashPage(db, fgaClient, driver, { pageId: child, userId: 'dev-user' }) // the child is its own root
    await trashPage(db, fgaClient, driver, { pageId: parent, userId: 'dev-user' }) // the parent is trashed separately
    const r = await restorePage(db, fgaClient, driver, { pageId: child, userId: 'dev-user' })
    expect(r.reparented).toBe(true) // the parent is still trashed
    const [row] = await adminPool<[{ parent_id: string | null }?]>`SELECT parent_id FROM pages WHERE id = ${child}`
    expect(row?.parent_id).toBeNull()
    await restorePage(db, fgaClient, driver, { pageId: parent, userId: 'dev-user' })
  })

  it('purging a root also destroys a nested trash root inside it', async () => {
    const outer = await mkPage('T4 PurgeOuter', 'o')
    const inner = await mkPage('T4 PurgeInner', 'i', outer)
    await trashPage(db, fgaClient, driver, { pageId: inner, userId: 'dev-user' }) // nested, own root
    await trashPage(db, fgaClient, driver, { pageId: outer, userId: 'dev-user' })
    await permanentlyDeletePage(db, fgaClient, driver, { pageId: outer, userId: 'dev-user' })
    // no nested entry outlives its ancestor
    expect(await trashState(outer)).toBeNull()
    expect(await trashState(inner)).toBeNull()
  })

  it('a nested older trash root stays trashed when the outer root is restored', async () => {
    const outer = await mkPage('T4 Outer', 'o')
    const inner = await mkPage('T4 Inner', 'i', outer)
    await trashPage(db, fgaClient, driver, { pageId: inner, userId: 'dev-user' }) // older, own root
    await trashPage(db, fgaClient, driver, { pageId: outer, userId: 'dev-user' }) // trashed around it
    expect((await trashState(inner))?.deleted_root_id).toBe(inner) // kept its own entry
    await restorePage(db, fgaClient, driver, { pageId: outer, userId: 'dev-user' })
    // the inner root is still a separate trash entry
    expect((await trashState(outer))?.deleted_at).toBeNull()
    expect((await trashState(inner))?.deleted_at).not.toBeNull()
    await restorePage(db, fgaClient, driver, { pageId: inner, userId: 'dev-user' })
    expect((await trashState(inner))?.deleted_at).toBeNull()
  })
})

// Trash listing
describe('listSpaceTrash shows only manageable entries', () => {
  it('lists roots only, shows a viewer without page-manage nothing and 404s an unknown space', async () => {
    const root = await mkPage('T5 Root', 'r')
    const child = await mkPage('T5 Child', 'c', root)
    await trashPage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' })
    const viewerGrant = [{ user: 'user:viewer-t5', relation: 'viewer', object: `space:${spaceId}` }]
    await writeTuples(fgaClient, viewerGrant)
    try {
      const mine = await listSpaceTrash(db, fgaClient, { spaceId, userId: 'dev-user' })
      const entry = mine.find((e) => e.id === root)
      expect(entry).toBeDefined()
      expect(entry!.descendants).toBe(1)
      expect(mine.map((e) => e.id)).not.toContain(child) // roots only

      // A viewer without manage gets 200 with the entry omitted.
      const theirs = await listSpaceTrash(db, fgaClient, { spaceId, userId: 'viewer-t5' })
      expect(theirs.map((e) => e.id)).not.toContain(root)
      expect(theirs.map((e) => e.title)).not.toContain('T5 Root')

      // No view on the space, or unknown space: 404.
      await expect(listSpaceTrash(db, fgaClient, { spaceId, userId: 'stranger-t5' })).rejects.toMatchObject({ statusCode: 404 })
      await expect(listSpaceTrash(db, fgaClient, { spaceId: 'no-such-space', userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
    } finally {
      await deleteTuples(fgaClient, viewerGrant).catch(() => {})
      await restorePage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' }).catch(() => {})
    }
  })
})

// Restore and purge authorization
describe('restore, purge and list authorization', () => {
  it('gives a non-manage caller and a non-root target a 404 on restore and purge', async () => {
    const root = await mkPage('T6 Root', 'r')
    const child = await mkPage('T6 Child', 'c', root)
    await trashPage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' })
    try {
      // A stranger learns nothing.
      await expect(restorePage(db, fgaClient, driver, { pageId: root, userId: 'stranger' })).rejects.toMatchObject({ statusCode: 404 })
      await expect(permanentlyDeletePage(db, fgaClient, driver, { pageId: root, userId: 'stranger' })).rejects.toMatchObject({ statusCode: 404 })
      // A non-root entry is not restorable on its own, even by a manager.
      await expect(restorePage(db, fgaClient, driver, { pageId: child, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
      await expect(permanentlyDeletePage(db, fgaClient, driver, { pageId: child, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
      // A live page is refused with 400 in the default trash_only mode.
      const live = await mkPage('T6 Live', 'l')
      await adminPool`UPDATE spaces SET delete_mode = 'trash_only' WHERE id = ${spaceId}` // set explicitly: another file may change the tenant default
      await expect(permanentlyDeletePage(db, fgaClient, driver, { pageId: live, userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 400, reason: 'delete_mode' })
      // unknown id
      await expect(restorePage(db, fgaClient, driver, { pageId: 'no-such-page', userId: 'dev-user' })).rejects.toMatchObject({ statusCode: 404 })
    } finally {
      await restorePage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' }).catch(() => {})
    }
  })

  it('routes reject a share_link guest token', async () => {
    const app: FastifyInstance = await buildApp()
    await app.ready()
    try {
      const guestTok = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: 'tenant_dev', shareLinkId: 'demo_view_perm', resource: { type: 'page', id: 'demo' }, capability: 'view' })
      for (const req of [
        { method: 'POST' as const, url: '/pages/demo/restore' },
        { method: 'DELETE' as const, url: '/pages/demo?permanent=true' },
        { method: 'GET' as const, url: `/spaces/${spaceId}/trash` },
      ]) {
        const res = await app.inject({ ...req, headers: { host: 'dev.localhost', authorization: `Bearer ${guestTok}` } })
        expect(res.statusCode, `${req.method} ${req.url}`).toBeGreaterThanOrEqual(401)
        expect(res.statusCode, `${req.method} ${req.url}`).not.toBe(200)
      }
    } finally {
      await app.close()
    }
  })
})

// comment_direct
describe('comment_direct grants', () => {
  it('a comment_direct grant confers comment (and its view), and trash removes it', async () => {
    const p = await mkPage('T7 Commentable', 'c')
    const grant = [{ user: 'user:commenter-t7', relation: 'comment_direct', object: `page:${p}` }]
    await writeTuples(fgaClient, grant)
    try {
      expect(await check(fgaClient, 'user:commenter-t7', 'comment', { type: 'page', id: p })).toBe(true)
      expect(await check(fgaClient, 'user:commenter-t7', 'view', { type: 'page', id: p })).toBe(true)
      await trashPage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' })
      expect(await check(fgaClient, 'user:commenter-t7', 'comment', { type: 'page', id: p })).toBe(false)
      await restorePage(db, fgaClient, driver, { pageId: p, userId: 'dev-user' })
      expect(await check(fgaClient, 'user:commenter-t7', 'comment', { type: 'page', id: p })).toBe(true)
    } finally {
      await deleteTuples(fgaClient, grant).catch(() => {})
    }
  })

  it('a comment-granted member is in the search viewers', async () => {
    const p = await mkPage('T8 Indexed', 'indexed body')
    const grant = [{ user: 'user:commenter-t8', relation: 'comment_direct', object: `page:${p}` }]
    await writeTuples(fgaClient, grant)
    try {
      const doc = await buildSearchDoc(pool, fgaClient, p, tenant.id)
      expect(doc).not.toBeNull()
      // Reading the plain 'comment' relation would drop them.
      expect(doc!.viewerUsers).toContain('user:commenter-t8')
    } finally {
      await deleteTuples(fgaClient, grant).catch(() => {})
    }
  })
})

// Retention sweep
describe('purges expired trash entries and stays idempotent across sweeps', () => {
  it('deletes a root older than 30 days with its subtree and keeps fresh ones', async () => {
    const oldRoot = await mkPage('TR Old', 'o')
    const oldChild = await mkPage('TR Old Child', 'oc', oldRoot)
    const freshRoot = await mkPage('TR Fresh', 'f')
    await trashPage(db, fgaClient, driver, { pageId: oldRoot, userId: 'dev-user' })
    await trashPage(db, fgaClient, driver, { pageId: freshRoot, userId: 'dev-user' })
    // Age both rows. The sweep keys on the root's deleted_at.
    await adminPool`UPDATE pages SET deleted_at = now() - interval '31 days' WHERE deleted_root_id = ${oldRoot}`

    const purged = await sweepExpiredTrash(fgaClient, driver)
    expect(purged).toBeGreaterThanOrEqual(1)
    expect(await trashState(oldRoot)).toBeNull()
    expect(await trashState(oldChild)).toBeNull()
    expect((await trashState(freshRoot))?.deleted_at).not.toBeNull()

    const again = await sweepExpiredTrash(fgaClient, driver)
    expect(again).toBe(0)

    await restorePage(db, fgaClient, driver, { pageId: freshRoot, userId: 'dev-user' })
  }, 60_000)
})
