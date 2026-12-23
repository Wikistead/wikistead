import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import IORedis from 'ioredis'
import { mintGuestToken } from '@wikistead/auth'
import { fgaClient, check, writeTuples, deleteTuples, deleteObjectTuples } from '@wikistead/authz'
import type { Tenant } from '@wikistead/types'
import { pool } from '../db/pool.js'
import { acquireTenantDb } from '../db/tenant-db.js'
import type { TenantDb } from '../db/index.js'
import { LogicalSearchDriver } from '../search/index.js'
import type { SearchDriver } from '../search/index.js'
import { createPage, trashPage, setPagePrivate, permanentlyDeletePage } from '../routes/pages.js'
import { createSpace } from '../routes/spaces.js'
import { createShareLink } from '../routes/share-links.js'
import { namespaceSchema, promoteTenantToNamespace } from '../db/namespace.js'
import { buildApp } from '../app.js'
import { createSession, SESSION_COOKIE } from '../auth/session.js'
import { ensureMembers } from './helpers/membership.js'
import { privateTenant, type PrivateTenant } from './helpers/private-tenant.js'
const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const valkey = new IORedis(TEST_VALKEY_URL)
const driver = new LogicalSearchDriver()
const asTenant = (id: string, isolation: 'logical' | 'namespace' = 'logical'): Tenant =>
  ({ id, slug: id, plan: 'business', isolation, seatQuantity: null }) as Tenant

const VIEWER = 'permdel-viewer'
const EDITOR = 'permdel-editor'
const OWNER = 'permdel-owner'
const B_ADMIN = 'permdel-badmin'

let A: PrivateTenant
let B: PrivateTenant
let db: TenantDb
let app: FastifyInstance
let spaceId: string
const extraTuples: { user: string; relation: string; object: string }[] = []
const cookies: Record<string, string> = {}

const P = (id: string) => ({ type: 'page' as const, id })

async function mkPage(title: string, parentId?: string, userId = 'dev-user'): Promise<string> {
  return (await createPage(db, fgaClient, driver, { tenantId: A.id, spaceId, userId, title, parentId })).id
}
// Publishing shape (row, the page's `space` tuple and the `published` wildcard pair), so a space editor
// gets `edit_live` and `trash`.
async function publish(ids: string[]): Promise<void> {
  await admin`UPDATE pages SET published_md = 'x', published_at = now() WHERE id = ANY(${ids})`
  for (const id of ids) {
    await writeTuples(fgaClient, [
      { user: `space:${spaceId}`, relation: 'space', object: `page:${id}` },
      { user: 'user:*', relation: 'published', object: `page:${id}` },
      { user: 'share_link:*', relation: 'published', object: `page:${id}` },
    ])
  }
}
const setMode = (mode: string | null) => admin`UPDATE spaces SET delete_mode = ${mode} WHERE id = ${spaceId}`
const pageRow = async (id: string) =>
  (await admin<{ id: string; deleted_root_id: string | null }[]>`SELECT id, deleted_root_id FROM pages WHERE id = ${id}`)[0] ?? null

// A member principal on tenant A: dev-user is the dev bearer. Anyone else rides a real session cookie.
const authFor = (sub: string, host = A.H.host): Record<string, string> =>
  sub === 'dev-user' ? { host, authorization: 'Bearer dev-token' } : { host, cookie: `${SESSION_COOKIE}=${cookies[sub]}` }
const del = (pageId: string, headers: Record<string, string>, query = '?permanent=true') =>
  app.inject({ method: 'DELETE', url: `/pages/${pageId}${query}`, headers })

beforeAll(async () => {
  A = await privateTenant(admin, 'tpermdel')
  B = await privateTenant(admin, 'tpermdelb')
  db = await acquireTenantDb(asTenant(A.id))
  spaceId = (await createSpace(db, fgaClient, { tenantId: A.id, userId: 'dev-user', plan: 'business', name: `permdel-${Date.now().toString(36)}` })).id
  await ensureMembers(A.id, [VIEWER, EDITOR, OWNER])
  extraTuples.push(
    { user: `user:${VIEWER}`, relation: 'viewer_member', object: `space:${spaceId}` },
    { user: `user:${EDITOR}`, relation: 'editor_member', object: `space:${spaceId}` },
    { user: `user:${OWNER}`, relation: 'editor_member', object: `space:${spaceId}` },
    // B_ADMIN is tenant B's admin and nothing in tenant A.
    { user: `user:${B_ADMIN}`, relation: 'member', object: `tenant:${B.id}` },
    { user: `user:${B_ADMIN}`, relation: 'admin', object: `tenant:${B.id}` },
  )
  for (const t of extraTuples) await writeTuples(fgaClient, [t]).catch(() => {})
  for (const sub of [VIEWER, EDITOR, OWNER]) {
    await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${A.id}, ${sub}, ${`${sub}@tpermdel.test`}, 'member') ON CONFLICT DO NOTHING`
    cookies[sub] = await createSession(valkey, { tenantId: A.id, sub })
  }
  await admin`INSERT INTO members (tenant_id, sub, email, role) VALUES (${B.id}, ${B_ADMIN}, ${`${B_ADMIN}@tpermdelb.test`}, 'admin') ON CONFLICT DO NOTHING`
  cookies[B_ADMIN] = await createSession(valkey, { tenantId: B.id, sub: B_ADMIN })
  app = await buildApp()
  await app.ready()
}, 60_000)

afterAll(async () => {
  await app?.close()
  const pages = (await admin<{ id: string }[]>`SELECT id FROM pages WHERE tenant_id = ${A.id}`).map((r) => r.id)
  for (const id of pages) await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
  await deleteObjectTuples(fgaClient, `space:${spaceId}`).catch(() => {})
  for (const t of extraTuples) await deleteTuples(fgaClient, [t]).catch(() => {})
  await db?.release()
  await A?.dispose().catch(() => {})
  await B?.dispose().catch(() => {})
  await valkey.quit()
  await admin.end()
  await pool.end()
}, 60_000)

// ── refusals ───────────────────────────────────────────────────────────────────

describe('without `delete`, live pages and trash roots are a 404', () => {
  it('a space viewer and an editor (trash, not delete) are refused in both states', async () => {
    await setMode('both')
    const live = await mkPage('permdel refuse live')
    const trashed = await mkPage('permdel refuse trashed')
    await publish([live, trashed])
    for (const id of [live, trashed]) {
      await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at)
                  VALUES (${A.id}, ${id}, 'f.png', 'image/png', ${`${A.id}/pages/${id}/a/f.png`}, 'confirmed', now())`
    }
    await trashPage(db, fgaClient, driver, { pageId: trashed, userId: 'dev-user' })
    // The editor holds `trash` but not `delete`.
    expect(await check(fgaClient, `user:${EDITOR}`, 'trash', P(live))).toBe(true)
    expect(await check(fgaClient, `user:${EDITOR}`, 'delete', P(live))).toBe(false)
    expect(await check(fgaClient, `user:${VIEWER}`, 'view', P(live))).toBe(true)

    // Record any search deletes the refused calls cause.
    const realDelete = app.searchDriver.deleteDoc.bind(app.searchDriver)
    const searchDeleted: string[] = []
    app.searchDriver.deleteDoc = async (id: string) => { searchDeleted.push(id); return realDelete(id) }
    try {
      for (const sub of [VIEWER, EDITOR]) {
        for (const id of [live, trashed]) {
          const res = await del(id, authFor(sub))
          expect(res.statusCode, `${sub} on ${id === live ? 'live' : 'trash root'}`).toBe(404)
          expect(res.json().code).toBe('not_found')
        }
      }
    } finally {
      app.searchDriver.deleteDoc = realDelete
    }
    expect(searchDeleted).toEqual([]) // the live page's search document was never asked to go
    expect(Number((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM search_outbox WHERE page_id = ${live} AND operation = 'delete'`)[0]!.n)).toBe(0)
    expect((await pageRow(live))?.deleted_root_id).toBeNull()
    expect((await pageRow(trashed))?.deleted_root_id).toBe(trashed)
    expect(Number((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE page_id = ANY(${[live, trashed]})`)[0]!.n)).toBe(2)
    expect(await check(fgaClient, `user:${VIEWER}`, 'view', P(live))).toBe(true) // its tuples were not swept
    await setMode(null)
  })
})

describe('refusals never reveal whether a page is in the trash', () => {
  it('without `delete`, live / trash root / trashed non-root / absent are byte-identical', async () => {
    const live = await mkPage('permdel uniform live')
    const root = await mkPage('permdel uniform root')
    const child = await mkPage('permdel uniform child', root)
    await publish([live, root, child])
    expect(await check(fgaClient, `user:${EDITOR}`, 'trash', P(live))).toBe(true)
    await trashPage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' })
    const absent = '00000000-0000-4000-8000-000000001689'
    for (const mode of ['trash_only', 'both', 'direct_only']) {
      await setMode(mode)
      for (const sub of [VIEWER, EDITOR]) {
        const answers = await Promise.all([live, root, child, absent].map((id) => del(id, authFor(sub))))
        const first = answers[0]!
        expect(first.statusCode).toBe(404)
        for (const r of answers) {
          expect(r.statusCode, `${sub} / ${mode}`).toBe(first.statusCode)
          expect(r.json().code).toBe('not_found')
          expect(r.body, `${sub} / ${mode}: body bytes`).toBe(first.body)
        }
      }
    }
    // A caller with `delete` gets the same 404 body for a trashed non-root as for an absent id.
    const [nonRoot, gone] = await Promise.all([del(child, authFor('dev-user')), del(absent, authFor('dev-user'))])
    expect(nonRoot.statusCode).toBe(404)
    expect(nonRoot.body).toBe(gone.body)
    expect((await pageRow(child))?.deleted_root_id).toBe(root) // and the non-root is untouched
    await setMode(null)
  })
})

describe('tenant B never reaches tenant A\'s page', () => {
  it('answers tenant B admins with 404 and leaves A\'s page, revisions, files and tuples intact', async () => {
    await setMode('both')
    const id = await mkPage('permdel cross-tenant')
    const key = `${A.id}/pages/${id}/x/f.png`
    await admin`INSERT INTO attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at)
                VALUES (${A.id}, ${id}, 'f.png', 'image/png', ${key}, 'confirmed', now())`
    await admin`INSERT INTO revisions (tenant_id, page_id, ydoc_key, title) VALUES (${A.id}, ${id}, ${`${A.id}/rev/${id}/1`}, 'r1')`
    // dev-user is an admin of both private tenants, so only the tenant-scoped row read stops it.
    for (const headers of [authFor(B_ADMIN, B.H.host), authFor('dev-user', B.H.host)]) {
      const res = await del(id, headers)
      expect(res.statusCode).toBe(404)
      expect(res.json().code).toBe('not_found')
    }
    expect(await pageRow(id)).not.toBeNull()
    expect(Number((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM revisions WHERE page_id = ${id}`)[0]!.n)).toBe(1)
    expect(Number((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM attachments WHERE page_id = ${id}`)[0]!.n)).toBe(1)
    expect(await check(fgaClient, 'user:dev-user', 'delete', P(id))).toBe(true) // the tuples were never swept
    expect((await admin`SELECT 1 FROM storage_purge_outbox WHERE s3_key = ${key}`).length).toBe(0)
    await setMode(null)
  })
})

describe('refuses guest share-link tokens before the handler', () => {
  it('a view and an edit token on the page get 401, and the page is intact', async () => {
    await setMode('both')
    const id = await mkPage('permdel guest')
    for (const capability of ['view', 'edit'] as const) {
      const link = await createShareLink(db, fgaClient, { tenantId: A.id, plan: 'business', userId: 'dev-user', resource: P(id), capability, expiresInSeconds: null })
      const tok = await mintGuestToken({ secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 }, { tenantId: A.id, shareLinkId: link.id, resource: P(id), capability })
      for (const query of ['?permanent=true', '']) {
        const res = await del(id, { host: A.H.host, authorization: `Bearer ${tok}` }, query)
        expect(res.statusCode, `${capability} token ${query || '(trash)'}`).toBe(401)
      }
    }
    expect((await pageRow(id))?.deleted_root_id).toBeNull()
    expect(Number((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM share_links WHERE resource_id = ${id}`)[0]!.n)).toBe(2)
    await setMode(null)
  })
})

// ── the pathway follows the page's state ─────────────────────────────────────────

describe('live versus already trashed', () => {
  it('a live page is deleted under both and direct_only, and is 400 delete_mode under trash_only', async () => {
    for (const mode of ['both', 'direct_only']) {
      await setMode(mode)
      const id = await mkPage(`permdel live ${mode}`)
      const res = await del(id, authFor('dev-user'))
      expect(res.statusCode, mode).toBe(204)
      expect(await pageRow(id)).toBeNull()
    }
    await setMode('trash_only')
    const kept = await mkPage('permdel live trash_only')
    const res = await del(kept, authFor('dev-user'))
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('delete_mode')
    expect((await pageRow(kept))?.deleted_root_id).toBeNull()
    await setMode(null)
  })

  it('purges a trash root under every mode and leaves a trashed non-root intact with a 404', async () => {
    for (const mode of ['trash_only', 'both', 'direct_only']) {
      await setMode('both')
      const root = await mkPage(`permdel purge ${mode}`)
      const child = await mkPage(`permdel purge child ${mode}`, root)
      await trashPage(db, fgaClient, driver, { pageId: root, userId: 'dev-user' })
      await setMode(mode)
      const nonRoot = await del(child, authFor('dev-user'))
      expect(nonRoot.statusCode, `non-root under ${mode}`).toBe(404)
      expect((await pageRow(child))?.deleted_root_id).toBe(root)
      const res = await del(root, authFor('dev-user'))
      expect(res.statusCode, `root under ${mode}`).toBe(204)
      expect(await pageRow(root)).toBeNull()
      expect(await pageRow(child)).toBeNull()
    }
    await setMode(null)
  })
})

// ── the subtree gate ────────────────────────────────────────────────────────────

describe('refuses the whole subtree if the caller cannot delete one page', () => {
  // A folder owned by the space manager, with a private draft under it that only its creator may delete
  // (`private` cuts delete_from_space / manage_from_space, and delete_inherited needs a published page).
  async function folderWithPrivateChild(label: string) {
    const folder = await mkPage(`permdel folder ${label}`)
    const middle = await mkPage(`permdel middle ${label}`, folder)
    // A page can only be created under one its author can open.
    await writeTuples(fgaClient, [{ user: `user:${OWNER}`, relation: 'view_direct', object: `page:${middle}` }])
    const secret = await mkPage(`permdel SECRET-${label}`, middle, OWNER)
    await setPagePrivate(db, fgaClient, driver, { pageId: secret, tenantId: A.id, userId: OWNER, plan: 'business' })
    // The caller may delete the folder and the middle page, but not the private one.
    expect(await check(fgaClient, 'user:dev-user', 'delete', P(folder))).toBe(true)
    expect(await check(fgaClient, 'user:dev-user', 'delete', P(middle))).toBe(true)
    expect(await check(fgaClient, 'user:dev-user', 'delete', P(secret))).toBe(false)
    return { folder, middle, secret }
  }

  it('answers 403 delete_subtree for a live folder without ids or titles, and deletes nothing', async () => {
    await setMode('both')
    const { folder, middle, secret } = await folderWithPrivateChild('live')
    const res = await del(folder, authFor('dev-user'))
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('delete_subtree')
    for (const leak of [folder, middle, secret, 'SECRET']) expect(res.body).not.toContain(leak)
    for (const id of [folder, middle, secret]) expect((await pageRow(id))?.deleted_root_id, id).toBeNull()
    expect(await check(fgaClient, 'user:dev-user', 'delete', P(folder))).toBe(true) // no tuple was swept
    expect(await check(fgaClient, `user:${OWNER}`, 'delete', P(secret))).toBe(true)
    await setMode(null)
  })

  it('answers 403 delete_subtree for a trash root and keeps the whole trash entry', async () => {
    await setMode('both')
    const { folder, middle, secret } = await folderWithPrivateChild('trash')
    await trashPage(db, fgaClient, driver, { pageId: folder, userId: 'dev-user' }) // a delete holder may trash it
    const res = await del(folder, authFor('dev-user'))
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('delete_subtree')
    for (const id of [folder, middle, secret]) expect((await pageRow(id))?.deleted_root_id, id).toBe(folder)
    await setMode(null)
  })

  it('the same subtree goes once the caller may delete every page in it', async () => {
    await setMode('both')
    const { folder, middle, secret } = await folderWithPrivateChild('granted')
    const grant = { user: 'user:dev-user', relation: 'delete_direct', object: `page:${secret}` }
    await writeTuples(fgaClient, [grant])
    const res = await del(folder, authFor('dev-user'))
    expect(res.statusCode).toBe(204)
    for (const id of [folder, middle, secret]) expect(await pageRow(id), id).toBeNull()
    await setMode(null)
  })
})

// ── what a permanent deletion removes ───────────────────────────────────────────

// Every page-keyed table and the column that names the page. `page_links` is counted by its outgoing
// side only: an incoming link (`to_page_id`) is dangling by design and stays.
const PAGE_KEYED: [table: string, column: string][] = [
  ['pages', 'id'], ['attachments', 'page_id'], ['revisions', 'page_id'], ['comment_threads', 'page_id'],
  ['page_links', 'from_page_id'], ['page_tags', 'page_id'], ['checkbox_events', 'page_id'],
  ['orphan_claims', 'page_id'], ['auto_watch_marks', 'page_id'],
]

// Seed one row of every page-keyed kind for `pageId`, in `schema` (public or ns_<tenant>).
async function seedRows(schema: string, tenantId: string, pageId: string, outsideId: string, keys: { att: string; rev: string }): Promise<string> {
  const q = (text: string, params: unknown[]) => admin.unsafe(text, params as never[])
  await q(`INSERT INTO ${schema}.attachments (tenant_id, page_id, filename, content_type, s3_key, status, confirmed_at) VALUES ($1, $2, 'f.png', 'image/png', $3, 'confirmed', now())`, [tenantId, pageId, keys.att])
  await q(`INSERT INTO ${schema}.revisions (tenant_id, page_id, ydoc_key, title) VALUES ($1, $2, $3, 'r1')`, [tenantId, pageId, keys.rev])
  const [thread] = await q(`INSERT INTO ${schema}.comment_threads (tenant_id, page_id, created_by) VALUES ($1, $2, 'dev-user') RETURNING id`, [tenantId, pageId])
  const [comment] = await q(`INSERT INTO ${schema}.comments (tenant_id, thread_id, body, author_sub) VALUES ($1, $2, 'c', 'dev-user') RETURNING id`, [tenantId, (thread as unknown as { id: string }).id])
  await q(`INSERT INTO ${schema}.page_links (tenant_id, from_page_id, to_page_id, type) VALUES ($1, $2, $3, 'link')`, [tenantId, pageId, outsideId])
  await q(`INSERT INTO ${schema}.page_links (tenant_id, from_page_id, to_page_id, type) VALUES ($1, $2, $3, 'link')`, [tenantId, outsideId, pageId]) // incoming: stays
  await q(`INSERT INTO ${schema}.page_tags (tenant_id, page_id, tag, display) VALUES ($1, $2, 'tpermdel', 'TPermDel')`, [tenantId, pageId])
  await q(`INSERT INTO ${schema}.checkbox_events (tenant_id, page_id, actor, checkbox_index, checked) VALUES ($1, $2, 'user:dev-user', 0, true)`, [tenantId, pageId])
  await q(`INSERT INTO ${schema}.orphan_claims (tenant_id, page_id, admin_sub, expires_at) VALUES ($1, $2, 'dev-user', now() + interval '1 day')`, [tenantId, pageId])
  await q(`INSERT INTO ${schema}.auto_watch_marks (tenant_id, member_sub, page_id) VALUES ($1, 'permdel-watcher', $2)`, [tenantId, pageId])
  await q(`INSERT INTO ${schema}.share_links (tenant_id, resource_type, resource_id, capability, created_by) VALUES ($1, 'page', $2, 'view', 'user:dev-user')`, [tenantId, pageId])
  return (comment as unknown as { id: string }).id
}

async function remaining(schema: string, ids: string[], commentIds: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const [table, column] of PAGE_KEYED) {
    const [r] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.${table} WHERE ${column} = ANY($1)`, [ids] as never[])
    out[table] = (r as unknown as { n: number }).n
  }
  const [c] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.comments WHERE id = ANY($1)`, [commentIds] as never[])
  out.comments = (c as unknown as { n: number }).n
  const [s] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.share_links WHERE resource_type = 'page' AND resource_id = ANY($1)`, [ids] as never[])
  out.share_links = (s as unknown as { n: number }).n
  return out
}
const allZero = () => Object.fromEntries([...PAGE_KEYED.map(([t]) => t), 'comments', 'share_links'].map((t) => [t, 0]))

// A search driver whose deletes are recorded and then fail, so the outbox rows stay to be counted.
function holdingDriver(): SearchDriver & { deleted: string[] } {
  const d = new LogicalSearchDriver() as unknown as SearchDriver & { deleted: string[] }
  d.deleted = []
  d.deleteDoc = async (id: string) => { d.deleted.push(id); throw new Error('held for the test') }
  return d
}

describe('deletes every page-keyed row of a three-level subtree', () => {
  it('deletes rows, links and search entries, records purges and clears home on the shared route', async () => {
    await setMode('both')
    const outside = await mkPage('permdel outside')
    const root = await mkPage('permdel what root')
    const child = await mkPage('permdel what child', root)
    const grandchild = await mkPage('permdel what grandchild', child)
    const ids = [root, child, grandchild]
    const keys = Object.fromEntries(ids.map((id) => [id, { att: `${A.id}/pages/${id}/w/f.png`, rev: `${A.id}/revisions/${id}/w1` }]))
    const commentIds: string[] = []
    for (const id of ids) commentIds.push(await seedRows('public', A.id, id, outside, keys[id]!))
    await admin`UPDATE spaces SET home_page_id = ${root} WHERE id = ${spaceId}`
    const seeded = await remaining('public', ids, commentIds)
    for (const [t, n] of Object.entries(seeded)) expect(n, `seeded ${t}`).toBeGreaterThanOrEqual(3)

    const realDelete = app.searchDriver.deleteDoc.bind(app.searchDriver)
    const deleted: string[] = []
    app.searchDriver.deleteDoc = async (id: string) => { deleted.push(id); throw new Error('held for the test') }
    try {
      const res = await del(root, authFor('dev-user'))
      expect(res.statusCode).toBe(204)
    } finally {
      app.searchDriver.deleteDoc = realDelete
    }
    expect(await remaining('public', ids, commentIds)).toEqual(allZero())
    // The incoming link from a surviving page stays (dangling by design).
    expect(Number((await admin<{ n: number }[]>`SELECT count(*)::int AS n FROM page_links WHERE from_page_id = ${outside} AND to_page_id = ANY(${ids})`)[0]!.n)).toBe(3)
    expect((await admin<{ home_page_id: string | null }[]>`SELECT home_page_id FROM spaces WHERE id = ${spaceId}`)[0]!.home_page_id).toBeNull()
    const intents = await admin<{ kind: string; s3_key: string }[]>`SELECT kind, s3_key FROM storage_purge_outbox WHERE tenant_id = ${A.id} AND s3_key = ANY(${ids.flatMap((id) => [keys[id]!.att, keys[id]!.rev])})`
    expect(intents.filter((i) => i.kind === 'attachment').map((i) => i.s3_key).sort()).toEqual(ids.map((id) => keys[id]!.att).sort())
    expect(intents.filter((i) => i.kind === 'revision_body').map((i) => i.s3_key).sort()).toEqual(ids.map((id) => keys[id]!.rev).sort())
    const searchRows = await admin<{ page_id: string }[]>`SELECT page_id FROM search_outbox WHERE page_id = ANY(${ids}) AND operation = 'delete'`
    expect(searchRows.map((r) => r.page_id).sort()).toEqual([...ids].sort())
    // The FGA tuples of every page went too.
    for (const id of ids) expect(await check(fgaClient, 'user:dev-user', 'view', P(id)), id).toBe(false)
    await admin`DELETE FROM search_outbox WHERE page_id = ANY(${ids})`
    await setMode(null)
  })

  describe('a namespace-isolated tenant (no foreign keys, so nothing cascades)', () => {
    const nsTenantId = `nstest_permdel_${Date.now().toString(36)}`
    const schema = namespaceSchema(nsTenantId)
    const nsSpace = `ns-permdel-space-${Date.now().toString(36)}`
    const [root, child, grandchild, outside] = ['root', 'child', 'grandchild', 'outside'].map((n) => `ns-permdel-${n}-${Date.now().toString(36)}`) as [string, string, string, string]
    const ids = [root, child, grandchild]
    const commentIds: string[] = []
    const keys = Object.fromEntries(ids.map((id) => [id, { att: `${nsTenantId}/pages/${id}/a/f.png`, rev: `${nsTenantId}/revisions/${id}/1` }]))
    const grants = [
      { user: 'user:dev-user', relation: 'manager', object: `space:${nsSpace}` },
      ...[...ids, outside].map((id) => ({ user: `space:${nsSpace}`, relation: 'space', object: `page:${id}` })),
      { user: `page:${root}`, relation: 'parent', object: `page:${child}` },
      { user: `page:${child}`, relation: 'parent', object: `page:${grandchild}` },
    ]

    beforeAll(async () => {
      await admin`INSERT INTO tenants (id, slug, plan, isolation) VALUES (${nsTenantId}, ${nsTenantId}, 'free', 'logical') ON CONFLICT (id) DO NOTHING`
      await promoteTenantToNamespace({ id: nsTenantId, slug: nsTenantId, plan: 'free', isolation: 'logical', seatQuantity: null } as Tenant, admin)
      await admin.unsafe(`INSERT INTO ${schema}.spaces (id, tenant_id, name, home_page_id) VALUES ($1, $2, 'ns permdel', $3)`, [nsSpace, nsTenantId, root])
      await admin.unsafe(`INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'outside')`, [outside, nsTenantId, nsSpace])
      await admin.unsafe(`INSERT INTO ${schema}.pages (id, tenant_id, space_id, title) VALUES ($1, $2, $3, 'root')`, [root, nsTenantId, nsSpace])
      await admin.unsafe(`INSERT INTO ${schema}.pages (id, tenant_id, space_id, parent_id, title) VALUES ($1, $2, $3, $4, 'child')`, [child, nsTenantId, nsSpace, root])
      await admin.unsafe(`INSERT INTO ${schema}.pages (id, tenant_id, space_id, parent_id, title) VALUES ($1, $2, $3, $4, 'grandchild')`, [grandchild, nsTenantId, nsSpace, child])
      for (const id of ids) commentIds.push(await seedRows(schema, nsTenantId, id, outside, keys[id]!))
      await writeTuples(fgaClient, grants)
    }, 60_000)

    afterAll(async () => {
      await deleteTuples(fgaClient, grants).catch(() => {})
      for (const id of [...ids, outside]) await deleteObjectTuples(fgaClient, `page:${id}`).catch(() => {})
      await admin`DELETE FROM storage_purge_outbox WHERE tenant_id = ${nsTenantId}`.catch(() => {})
      await admin`DELETE FROM public.search_outbox WHERE tenant_id = ${nsTenantId}`.catch(() => {})
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {})
      await admin`DELETE FROM tenants WHERE id = ${nsTenantId}`.catch(() => {})
    }, 60_000)

    it('deletes every row, queues bodies and files, one search delete per page', async () => {
      const seeded = await remaining(schema, ids, commentIds)
      for (const [t, n] of Object.entries(seeded)) expect(n, `seeded ${t}`).toBe(3)
      const nsDb = await acquireTenantDb({ ...asTenant(nsTenantId, 'namespace'), plan: 'free' })
      const held = holdingDriver()
      try {
        await nsDb.sql`UPDATE spaces SET delete_mode = 'both' WHERE id = ${nsSpace}`
        await permanentlyDeletePage(nsDb, fgaClient, held, { pageId: root, userId: 'dev-user' })
      } finally {
        await nsDb.release()
      }
      expect(await remaining(schema, ids, commentIds)).toEqual(allZero())
      const [comments] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.comments`, [] as never[])
      expect((comments as unknown as { n: number }).n, 'no comment of a deleted page survives').toBe(0)
      const [incoming] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${schema}.page_links WHERE from_page_id = $1`, [outside] as never[])
      expect((incoming as unknown as { n: number }).n).toBe(3) // incoming links stay
      const [space] = await admin.unsafe(`SELECT home_page_id FROM ${schema}.spaces WHERE id = $1`, [nsSpace] as never[])
      expect((space as unknown as { home_page_id: string | null }).home_page_id).toBeNull()
      const intents = await admin<{ kind: string; s3_key: string }[]>`SELECT kind, s3_key FROM storage_purge_outbox WHERE tenant_id = ${nsTenantId}`
      expect(intents.filter((i) => i.kind === 'attachment').map((i) => i.s3_key).sort()).toEqual(ids.map((id) => keys[id]!.att).sort())
      expect(intents.filter((i) => i.kind === 'revision_body').map((i) => i.s3_key).sort()).toEqual(ids.map((id) => keys[id]!.rev).sort())
      const search = await admin<{ page_id: string }[]>`SELECT page_id FROM public.search_outbox WHERE tenant_id = ${nsTenantId} AND operation = 'delete'`
      expect(search.map((r) => r.page_id).sort()).toEqual([...ids].sort())
      // Give the fire-and-forget processor a moment, then confirm it asked the index to drop every page.
      for (let i = 0; i < 50 && held.deleted.length < ids.length; i++) await new Promise((r) => setTimeout(r, 20))
      expect([...held.deleted].sort()).toEqual([...ids].sort())
    }, 30_000)
  })
})

// ── parameter, retired routes, spec ─────────────────────────────────────────────

describe('the permanent parameter and the retired routes', () => {
  it('?permanent=yes answers 400 and touches nothing, while ?permanent=false trashes', async () => {
    await setMode('both')
    const id = await mkPage('permdel param')
    for (const bad of ['yes', '1', 'TRUE', '']) {
      const res = await del(id, authFor('dev-user'), `?permanent=${bad}`)
      expect(res.statusCode, `permanent=${bad}`).toBe(400)
      expect(res.json().code).toBe('invalid_parameter')
    }
    expect((await pageRow(id))?.deleted_root_id).toBeNull()
    const res = await del(id, authFor('dev-user'), '?permanent=false')
    expect(res.statusCode).toBe(204)
    expect((await pageRow(id))?.deleted_root_id).toBe(id)
    await setMode(null)
  })

  it('/purge and /permanent answer the unknown-route 404 and delete nothing', async () => {
    await setMode('both')
    const live = await mkPage('permdel retired live')
    const trashed = await mkPage('permdel retired trashed')
    await trashPage(db, fgaClient, driver, { pageId: trashed, userId: 'dev-user' })
    for (const [id, suffix] of [[trashed, 'purge'], [live, 'permanent']] as const) {
      const res = await app.inject({ method: 'DELETE', url: `/pages/${id}/${suffix}`, headers: authFor('dev-user') })
      expect(res.statusCode).toBe(404)
      expect(res.json()).toMatchObject({ code: 'not_found', detail: `Route DELETE:/pages/${id}/${suffix} not found` })
    }
    expect((await pageRow(live))?.deleted_root_id).toBeNull()
    expect((await pageRow(trashed))?.deleted_root_id).toBe(trashed)
    await setMode(null)
  })
})
