// Markdown export of a page subtree, a space, or the whole tenant. Exports the published version.
// Referenced attachments are bundled beside the page and linked by relative path
// (a presigned URL would expire and leak a bearer token in the file).
//
// Every page and space is view-filtered: what the user cannot view is omitted, never revealed. Not
// admin-gated, so anyone can export what they can see. storage.getObject bypasses auth, so `view` is
// re-checked on each attachment's own page before its bytes are read.
import { zipSync, strToU8 } from 'fflate'
import type { OpenFgaClient } from '@openfga/sdk'
import { check } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'

const ATTACHMENT_REF = /!\[([^\]]*)\]\(wks-attachment:([^)\s]+)\)/g

// zipSync holds the whole archive in memory, so cap it: an oversized export returns 413 instead of
// exhausting the process.
export const MAX_EXPORT_BYTES = 200 * 1024 * 1024
export class ExportTooLargeError extends Error {
  constructor() { super('export exceeds the size limit'); this.name = 'ExportTooLargeError' }
}

export const SELECTION_EXPORT_CAP = 500 // the same bound the other bulk actions use

// Sanitize user content into a safe ZIP path segment: no traversal or separators (zip-slip).
export function safeSegment(s: string, fallback: string): string {
  const cleaned = (s || '')
    .replace(/[/\\]/g, '-') // path separators
    .replace(/\.{2,}/g, '.') // collapse runs of dots (.., ...)
    .replace(/[\x00-\x1f<>:"|?*]/g, '') // control chars + reserved (keeps spaces/letters/digits/unicode)
    .replace(/^[.\s]+|[.\s]+$/g, '') // leading/trailing dots & spaces
    .slice(0, 80)
  return cleaned || fallback
}

// Image entry name is `<id>.<ext>`. The user-supplied filename never enters the path.
export function imageEntryName(id: string, filename: string, contentType: string): string {
  const fromName = /\.([A-Za-z0-9]{1,8})$/.exec(filename || '')?.[1]
  const fromType = /\/([a-z0-9.+-]+)/.exec(contentType || '')?.[1]
  const ext = (fromName || fromType || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin'
  return `${id}.${ext}`
}

interface PageRow { id: string; title: string | null; published_md: string | null }
export type TreePage = { dir: string; id: string; title: string; body: string; published: boolean }

// The manifest at the ZIP root lets the importer restore titles and remap `/p/<oldId>` links, which
// `index.md` files alone cannot carry. Bump the version when the layout changes.
export const MANIFEST_FORMAT_VERSION = 1
export interface ExportManifest {
  formatVersion: number
  pages: { oldId: string; dir: string; title: string; published: boolean }[]
  // Per-space home pages. spaceDir '' is the archive root (a space export). Optional. Older importers ignore it.
  homes?: { spaceDir: string; oldId: string }[]
}
export function buildManifest(pages: readonly TreePage[]): ExportManifest {
  return {
    formatVersion: MANIFEST_FORMAT_VERSION,
    pages: pages.map((p) => ({ oldId: p.id, dir: p.dir, title: p.title, published: p.published })),
  }
}

// Collect the viewable subtree rooted at rootId, each page with a unique zip dir. `used` is shared
// across roots so directory names stay unique across a whole space or tenant export.
async function collectTree(
  db: TenantDb,
  fga: OpenFgaClient,
  userId: string,
  rootId: string,
  startPrefix = '',
  used: Set<string> = new Set(),
): Promise<TreePage[] | null> {
  if (!(await check(fga, `user:${userId}`, 'view', { type: 'page', id: rootId }))) return null
  const out: TreePage[] = []

  async function walk(pageId: string, prefix: string): Promise<void> {
    const [row] = await db.sql<PageRow[]>`SELECT id, title, published_md FROM pages WHERE id = ${pageId}`
    if (!row) return
    const base = safeSegment(row.title ?? '', row.id)
    let dir = prefix ? `${prefix}/${base}` : base
    for (let n = 2; used.has(dir); n++) dir = `${prefix ? `${prefix}/` : ''}${base}-${n}` // sibling / cross-root collisions
    used.add(dir)
    // Unpublished pages export as published:false so the importer recreates them as empty drafts.
    out.push({ dir, id: row.id, title: row.title ?? '', body: row.published_md ?? '', published: row.published_md != null })
    const kids = await db.sql<{ id: string }[]>`
      SELECT id FROM pages WHERE parent_id = ${pageId} ORDER BY position, created_at`
    for (const k of kids) {
      if (await check(fga, `user:${userId}`, 'view', { type: 'page', id: k.id })) await walk(k.id, dir)
    }
  }
  await walk(rootId, startPrefix)
  return out
}

// Asks for the room before the bytes are read, since one file may be larger than the server's memory.
async function readWithin(storage: StorageDriver, budget: { used: number }, a: { s3_key: string; size_bytes: string | null }): Promise<Uint8Array> {
  if (budget.used + Number(a.size_bytes ?? 0) > MAX_EXPORT_BYTES) throw new ExportTooLargeError()
  return storage.getObject(a.s3_key)
}

// Write a subtree's pages and their authorized images into `files`. `budget` spans the whole export.
export async function bundlePages(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  userId: string,
  tree: TreePage[],
  files: Record<string, Uint8Array>,
  budget: { used: number },
): Promise<void> {
  const add = (name: string, data: Uint8Array) => {
    budget.used += data.length
    if (budget.used > MAX_EXPORT_BYTES) throw new ExportTooLargeError()
    files[name] = data
  }
  for (const page of tree) {
    const refIds = [...page.body.matchAll(ATTACHMENT_REF)].map((m) => m[2]!)
    const entryById = new Map<string, string>() // id → relative name (images/<id>.<ext>)
    if (refIds.length) {
      const rows = await db.sql<{ id: string; page_id: string; s3_key: string; filename: string; content_type: string; size_bytes: string | null }[]>`
        SELECT id, page_id, s3_key, filename, content_type, size_bytes FROM attachments
        WHERE id = ANY(${db.sql.array([...new Set(refIds)])}) AND status = 'confirmed'`
      for (const a of rows) {
        // Check view on the attachment's own page: a page may reference another page's private attachment.
        if (!(await check(fga, `user:${userId}`, 'view', { type: 'page', id: a.page_id }))) continue
        const name = imageEntryName(a.id, a.filename, a.content_type)
        add(`${page.dir}/images/${name}`, await readWithin(storage, budget, a))
        entryById.set(a.id, `images/${name}`)
      }
    }
    const md = page.body.replace(ATTACHMENT_REF, (m, alt, id) =>
      entryById.has(id) ? `![${alt}](${entryById.get(id)})` : m,
    )
    add(`${page.dir}/index.md`, strToU8(md))
  }
}

// Bundle a space's home page as `<prefix>_home.md` (images in `<prefix>_home_images/`) instead of a
// page directory. Returns null when there is no home or it is not viewable.
async function bundleHomePage(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  userId: string,
  spaceId: string,
  prefix: string,
  files: Record<string, Uint8Array>,
  budget: { used: number },
): Promise<TreePage | null> {
  const [sp] = await db.sql<[{ home_page_id: string | null }?]>`SELECT home_page_id FROM spaces WHERE id = ${spaceId}`
  const homeId = sp?.home_page_id
  if (!homeId) return null
  if (!(await check(fga, `user:${userId}`, 'view', { type: 'page', id: homeId }))) return null
  const [row] = await db.sql<{ id: string; title: string; published_md: string | null }[]>`
    SELECT id, title, published_md FROM pages WHERE id = ${homeId} AND deleted_at IS NULL`
  if (!row) return null
  const add = (name: string, data: Uint8Array) => {
    budget.used += data.length
    if (budget.used > MAX_EXPORT_BYTES) throw new ExportTooLargeError()
    files[name] = data
  }
  const body = row.published_md ?? ''
  const refIds = [...body.matchAll(ATTACHMENT_REF)].map((m) => m[2]!)
  const entryById = new Map<string, string>()
  if (refIds.length) {
    const rows = await db.sql<{ id: string; page_id: string; s3_key: string; filename: string; content_type: string; size_bytes: string | null }[]>`
      SELECT id, page_id, s3_key, filename, content_type, size_bytes FROM attachments
      WHERE id = ANY(${db.sql.array([...new Set(refIds)])}) AND status = 'confirmed'`
    for (const a of rows) {
      if (!(await check(fga, `user:${userId}`, 'view', { type: 'page', id: a.page_id }))) continue
      const name = imageEntryName(a.id, a.filename, a.content_type)
      add(`${prefix}_home_images/${name}`, await readWithin(storage, budget, a))
      entryById.set(a.id, `_home_images/${name}`)
    }
  }
  const md = body.replace(ATTACHMENT_REF, (m, alt, id) => (entryById.has(id) ? `![${alt}](${entryById.get(id)})` : m))
  add(`${prefix}_home.md`, strToU8(md))
  const dir = prefix ? `${prefix}_home` : '_home'
  return { dir, id: row.id, title: row.title ?? '', body: md, published: row.published_md != null }
}

export interface ExportResult { filename: string; contentType: string; body: Uint8Array }

export async function buildExport(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { userId: string; rootId: string },
): Promise<ExportResult | null> {
  const tree = await collectTree(db, fga, args.userId, args.rootId)
  if (!tree) return null // root not viewable → caller returns 404

  const files: Record<string, Uint8Array> = {}
  await bundlePages(db, fga, storage, args.userId, tree, files, { used: 0 })

  const rootName = safeSegment(tree[0]!.title, 'page')
  // A single page without images exports as a plain .md file.
  const onlyMd = Object.keys(files).filter((f) => !f.endsWith('/index.md'))
  if (tree.length === 1 && onlyMd.length === 0) {
    return { filename: `${rootName}.md`, contentType: 'text/markdown; charset=utf-8', body: files[`${tree[0]!.dir}/index.md`]! }
  }
  files['manifest.json'] = strToU8(JSON.stringify(buildManifest(tree), null, 2))
  return { filename: `${rootName}.zip`, contentType: 'application/zip', body: zipSync(files) }
}

// A whole space as one ZIP, one top-level directory per viewable root page. Returns null (404) without
// space `view`, so the space's existence is not revealed.
export async function buildSpaceExport(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { userId: string; spaceId: string },
): Promise<ExportResult | null> {
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId }))) return null
  const [space] = await db.sql<{ name: string }[]>`SELECT name FROM spaces WHERE id = ${args.spaceId}`
  if (!space) return null // space view true but row gone (cross-tenant probe) → 404

  // A viewable page under an unviewable root is omitted (fail closed). Per-page export still reaches it.
  // The home page is bundled separately as `_home.md`, so it is excluded here.
  const roots = await db.sql<{ id: string }[]>`
    SELECT p.id FROM pages p JOIN spaces s ON s.id = p.space_id
    WHERE p.space_id = ${args.spaceId} AND p.parent_id IS NULL
      AND (s.home_page_id IS NULL OR p.id != s.home_page_id)
    ORDER BY p.position, p.created_at`
  const files: Record<string, Uint8Array> = {}
  const budget = { used: 0 }
  const used = new Set<string>()
  const allPages: TreePage[] = []
  const home = await bundleHomePage(db, fga, storage, args.userId, args.spaceId, '', files, budget)
  if (home) allPages.push(home)
  for (const r of roots) {
    const tree = await collectTree(db, fga, args.userId, r.id, '', used) // view-filtered: an unviewable root yields null and is skipped
    if (tree) { await bundlePages(db, fga, storage, args.userId, tree, files, budget); allPages.push(...tree) }
  }
  if (allPages.length) {
    const manifest = buildManifest(allPages)
    if (home) manifest.homes = [{ spaceDir: '', oldId: home.id }]
    files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2))
  }
  return { filename: `${safeSegment(space.name, 'space')}.zip`, contentType: 'application/zip', body: zipSync(files) }
}

// A selection as one ZIP: each chosen page contributes its viewable subtree and attachments, like the
// space export. Pages the caller cannot view are silently omitted, so the response does not
// confirm they exist.
export async function buildSelectionExport(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { userId: string; spaceId: string; pageIds: string[] },
): Promise<ExportResult | null> {
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: args.spaceId }))) return null
  const [space] = await db.sql<{ name: string }[]>`SELECT name FROM spaces WHERE id = ${args.spaceId}`
  if (!space) return null // space view true but row gone (cross-tenant probe) → 404
  const requested = [...new Set(args.pageIds)]
  if (requested.length > SELECTION_EXPORT_CAP) {
    throw Object.assign(new Error(`selection exceeds the ${SELECTION_EXPORT_CAP}-page cap`), { statusCode: 400, reason: 'too_many' })
  }
  // Ids from another space or tenant drop out here. Ordered like the space export for a stable layout.
  const selected = requested.length
    ? await db.sql<{ id: string }[]>`
        SELECT id FROM pages
        WHERE id = ANY(${requested}) AND space_id = ${args.spaceId} AND deleted_root_id IS NULL
        ORDER BY position, created_at`
    : []

  const files: Record<string, Uint8Array> = {}
  const budget = { used: 0 }
  const used = new Set<string>()
  const allPages: TreePage[] = []
  for (const r of selected) {
    // A selected page under another selected page is bundled twice. `used` keeps the directories distinct.
    const tree = await collectTree(db, fga, args.userId, r.id, '', used) // view-filtered: an unviewable page yields null and is skipped
    if (tree) { await bundlePages(db, fga, storage, args.userId, tree, files, budget); allPages.push(...tree) }
  }
  if (allPages.length) files['manifest.json'] = strToU8(JSON.stringify(buildManifest(allPages), null, 2))
  return { filename: `${safeSegment(space.name, 'space')}-selection.zip`, contentType: 'application/zip', body: zipSync(files) }
}

// The whole tenant as one ZIP, one directory per viewable space. Always succeeds, with an empty archive if
// the caller can see nothing.
export async function buildTenantExport(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { userId: string },
): Promise<ExportResult> {
  const spaces = await db.sql<{ id: string; name: string }[]>`SELECT id, name FROM spaces ORDER BY created_at`
  const files: Record<string, Uint8Array> = {}
  const budget = { used: 0 }
  const usedSpaceDirs = new Set<string>()
  const allPages: TreePage[] = []
  const homes: { spaceDir: string; oldId: string }[] = []
  for (const s of spaces) {
    if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'space', id: s.id }))) continue
    let spaceDir = safeSegment(s.name, 'space')
    for (let n = 2; usedSpaceDirs.has(spaceDir); n++) spaceDir = `${safeSegment(s.name, 'space')}-${n}`
    usedSpaceDirs.add(spaceDir)
    const roots = await db.sql<{ id: string }[]>`
      SELECT p.id FROM pages p JOIN spaces sp ON sp.id = p.space_id
      WHERE p.space_id = ${s.id} AND p.parent_id IS NULL
        AND (sp.home_page_id IS NULL OR p.id != sp.home_page_id)
      ORDER BY p.position, p.created_at`
    const used = new Set<string>()
    // `<spaceDir>/_home.md` per space. The manifest carries the pointer per space.
    const home = await bundleHomePage(db, fga, storage, args.userId, s.id, `${spaceDir}/`, files, budget)
    if (home) { allPages.push(home); homes.push({ spaceDir, oldId: home.id }) }
    for (const r of roots) {
      const tree = await collectTree(db, fga, args.userId, r.id, spaceDir, used)
      if (tree) { await bundlePages(db, fga, storage, args.userId, tree, files, budget); allPages.push(...tree) }
    }
  }
  if (allPages.length) {
    const manifest = buildManifest(allPages)
    if (homes.length) manifest.homes = homes
    files['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2))
  }
  return { filename: 'workspace.zip', contentType: 'application/zip', body: zipSync(files) }
}
