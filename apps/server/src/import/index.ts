// Content import: turns an export ZIP (ours, or a third-party one) into a tree of pages in a space.
// Each source format is parsed into a format-neutral IR; one shared materializer creates the pages.
//
// The archive is untrusted. Unzip aborts mid-inflation when a size cap is hit, entry names are only
// tree labels (never write paths), and bodies are stored as Markdown and sanitized at render time.
import { Unzip, UnzipInflate, strFromU8, strToU8 } from 'fflate'
import * as Y from 'yjs'
import type { OpenFgaClient } from '@openfga/sdk'
import { resolveEntitlements, decideAllowance } from '@wikistead/entitlements'
import { extractHeadingsFromMarkdown } from '@wikistead/macro-render'
import type { TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'
import type { SearchDriver } from '../search/index.js'
import { makeS3Key } from '../storage/driver.js'
import { sniffInlineKind } from '../routes/attachments.js'
import { createPage, publishPage, deletePage, ancestorDepth, MAX_PAGE_DEPTH } from '../routes/pages.js'
import { noteNameOf, rewriteWikilinks, detectVaultDegradations, canvasDegradations, walkNodes, vaultAttachments, isIgnoredPath, convertVaultCallouts, isExcalidrawNote, convertExcalidrawNote } from './obsidian.js'
import { looksLikeNotionExport, splitNotionName, notionFolderName, parseCsv, csvToMarkdownTable, databaseDegradation, rewriteNotionLinks, convertNotionAsides } from './notion.js'
import { looksLikeConfluenceExport, convertConfluenceArchive, type ConfluenceArchive } from './confluence.js'
import { linkKey, withoutRepeatedTitle, hasObsidianComment } from './shared.js'
import { looksLikeDocmostExport, parseDocmostManifest, collapseEmptySegments, splitDocmostTitle, rewriteDocmostLinks, absolutizeAttachmentRefs, docmostKey, iconDegradation, DOCMOST_MANIFEST } from './docmost.js'
import type { DocmostLinkMaps } from './docmost.js'
import { looksLikeOutlineExport, rewriteOutlineLinks, outlineKey, outlineDocIdOf, outlineLinkTargets, safeDecodeOnce } from './outline.js'
import type { OutlineLinkMaps } from './outline.js'

// Zip-bomb caps: generous for a real workspace export, but they bound worst-case memory.
export const IMPORT_MAX_TOTAL_BYTES = 200 * 1024 * 1024 // total inflated across all entries
export const IMPORT_MAX_ENTRY_BYTES = 50 * 1024 * 1024 // any single inflated entry
export const IMPORT_MAX_ENTRIES = 5000

export class ImportTooLargeError extends Error {
  constructor(message = 'import archive exceeds a size limit') { super(message); this.name = 'ImportTooLargeError' }
}
export class ImportInvalidError extends Error {
  constructor(message = 'invalid import archive') { super(message); this.name = 'ImportInvalidError' }
}

// fflate's UnzipInflate is synchronous, so ondata fires during push(). A cap trips as soon as an entry
// or the running total exceeds it, and the error is thrown after push() returns. Only stored/deflate
// entries are supported.
export interface UnzipCaps { maxTotalBytes: number; maxEntryBytes: number; maxEntries: number }
const DEFAULT_CAPS: UnzipCaps = { maxTotalBytes: IMPORT_MAX_TOTAL_BYTES, maxEntryBytes: IMPORT_MAX_ENTRY_BYTES, maxEntries: IMPORT_MAX_ENTRIES }

export function streamingUnzip(archive: Uint8Array, caps: UnzipCaps = DEFAULT_CAPS): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {}
  let total = 0
  let count = 0
  let capErr: Error | null = null

  const uz = new Unzip((file) => {
    if (capErr) return
    if (++count > caps.maxEntries) { capErr = new ImportTooLargeError('too many archive entries'); return }
    const chunks: Uint8Array[] = []
    let entrySize = 0
    file.ondata = (err, chunk, final) => {
      if (capErr) return
      if (err) { capErr = err; return }
      entrySize += chunk.length
      total += chunk.length
      if (entrySize > caps.maxEntryBytes || total > caps.maxTotalBytes) {
        capErr = new ImportTooLargeError()
        try { file.terminate() } catch { /* stream already ended */ }
        return
      }
      chunks.push(chunk)
      if (final) {
        const out = new Uint8Array(entrySize)
        let o = 0
        for (const c of chunks) { out.set(c, o); o += c.length }
        files[file.name] = out
      }
    }
    // Only inflate the entries we can handle. file.start() throws for an unregistered compression method.
    try { file.start() } catch (e) { capErr = e as Error }
  })
  uz.register(UnzipInflate)
  try { uz.push(archive, true) } catch (e) { if (!capErr) capErr = e as Error }
  if (capErr) throw capErr
  return files
}

// ── Intermediate representation (format-neutral) ─────────────────────────────
export interface ImportAttachment { relPath: string; name: string; bytes: Uint8Array; mime: string }
export interface ImportNode {
  dir: string
  title: string
  markdown: string
  published: boolean
  oldId: string | null // from manifest, used to remap /p/<oldId> cross-links
  attachments: ImportAttachment[]
  children: ImportNode[]
  // The key this source uses for the node in its own links (Obsidian: note name). Only used to
  // build the link map during one import and never persisted as an id.
  sourceRef?: string
  /** The 32-hex id a Notion export puts in every filename: the key its links point at. */
  notionHex?: string | null
  /** True when this node came from an Obsidian Excalidraw note (`*.excalidraw.md`). */
  excalidrawNote?: boolean
  /** The `slugId` a Docmost manifest gives this page, which its full-URL links point at. */
  docmostSlug?: string | null
  /** True when a heading repeating the title was removed, which can leave the body empty. */
  titleStripped?: boolean
  /** True when the page must stay a draft: publishing it would show text its author had hidden. */
  holdDraft?: boolean
  /** True when the source had no file for this page. Links do not resolve to it. */
  synthetic?: boolean
  /** An empty page standing for a folder of the source. Published only when a page under it is. */
  folder?: boolean
  /** The Outline document id this node came from, for links written as `/doc/<slug>-<id>`. */
  outlineDocId?: string | null
  // Metadata an adapter carries over, serialised as YAML front matter (where tags already live).
  frontmatter?: Record<string, unknown>
  // The archive-root `_home.md`. Becomes the space home only if the space has none. An empty title
  // resolves to the space's name at materialize time.
  isHome?: boolean
}
export interface ExportManifest {
  formatVersion: number
  pages: { oldId: string; dir: string; title: string; published: boolean }[]
}
export interface ImportIR {
  roots: ImportNode[]
  hasManifest: boolean // false → plain-folder best-effort (dir-name titles, no oldId cross-link remap)
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', pdf: 'application/pdf', md: 'text/markdown', txt: 'text/plain',
}
function mimeFromName(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()
  return (ext && EXT_MIME[ext]) || 'application/octet-stream'
}
function baseName(path: string): string { return path.slice(path.lastIndexOf('/') + 1) }
function dirTitle(dir: string): string { return baseName(dir).replace(/-\d+$/, '') || 'Untitled' }

/**
 * Give every folder on a page's path a page, and return folder → page where the two are named
 * differently. An existing page is reused: the folder note (`Garden/Garden.md`), or for Notion the
 * page whose file name carries an id the folder name lacks. Otherwise an empty page is added.
 */
function addFolderPages(
  files: Record<string, Uint8Array>,
  pageDirs: string[],
  nodeByDir: Map<string, ImportNode>,
  folderNameOf?: (leaf: string) => { title: string; id: string | null },
): Map<string, string> {
  const pageDirSet = new Set(pageDirs)
  const folderPages = new Map<string, string>()
  // The one folder a whole archive is wrapped in (the vault's own folder) is not a page.
  const tops = new Set(Object.keys(files).map((n) => (n.includes('/') ? n.slice(0, n.indexOf('/')) : '')))
  const wrapper = tops.size === 1 ? [...tops][0]! : ''

  // Pages whose name differs from their folder's, keyed by `<parent folder>/<title>`.
  const byName = new Map<string, { dir: string; id: string }[]>()
  if (folderNameOf) {
    for (const dir of pageDirs) {
      const cut = dir.lastIndexOf('/')
      const { title, id } = folderNameOf(dir.slice(cut + 1))
      if (!id) continue
      const key = `${dir.slice(0, cut + 1)}${title}`
      byName.set(key, [...(byName.get(key) ?? []), { dir, id }])
    }
  }
  const claimed = new Set<string>()
  // Notion writes `Name abcd-ef12` when two pages share a title: the two ends of the page's id.
  const PARTIAL_ID = / ([0-9a-f]{4})-([0-9a-f]{4})$/i
  const sibling = (folder: string): string | undefined => {
    const partial = PARTIAL_ID.exec(folder)
    const key = partial ? folder.slice(0, partial.index) : folder
    return byName.get(key)?.find((c) => !claimed.has(c.dir)
      && (!partial || (c.id.startsWith(partial[1]!.toLowerCase()) && c.id.endsWith(partial[2]!.toLowerCase()))))?.dir
  }

  const folders = new Set<string>()
  for (const dir of pageDirs) {
    for (let at = dir.indexOf('/'); at > 0; at = dir.indexOf('/', at + 1)) folders.add(dir.slice(0, at))
  }
  // Partial ids first, so they claim their own pages before a plain name takes what is left.
  for (const folder of [...folders].sort((a, b) => Number(PARTIAL_ID.test(b)) - Number(PARTIAL_ID.test(a)))) {
    if (pageDirSet.has(folder) || folder === wrapper) continue
    const note = `${folder}/${baseName(folder)}`
    const existing = pageDirSet.has(note) ? note : sibling(folder)
    if (existing !== undefined) {
      folderPages.set(folder, existing)
      claimed.add(existing)
      // A folder note with no text of its own is published like a folder page.
      const node = nodeByDir.get(existing)!
      if (node.markdown.trim() === '') node.folder = true
      continue
    }
    nodeByDir.set(folder, {
      dir: folder, title: folderNameOf ? baseName(folder).replace(PARTIAL_ID, '') : baseName(folder),
      markdown: '', published: false, oldId: null, attachments: [], children: [], folder: true, synthetic: true,
    })
    pageDirs.push(folder)
  }
  if (pageDirs.length > IMPORT_MAX_ENTRIES) throw new ImportTooLargeError('too many pages')
  return folderPages
}

// Build the IR from the unzipped entries and the optional manifest. The export writes `<dir>/index.md`
// per page with attachments under `<dir>/images/`, and the manifest maps dir → {oldId, title, published}.
// A page's parent is the page whose dir is its longest strict prefix.
export function buildIR(
  files: Record<string, Uint8Array>,
  opts: {
    /** How a page's file name reads as a title, when a folder can be named without the file's id (Notion). */
    folderNameOf?: (leaf: string) => { title: string; id: string | null }
  } = {},
): ImportIR {
  let manifest: ExportManifest | null = null
  if (files['manifest.json']) {
    try {
      const parsed = JSON.parse(strFromU8(files['manifest.json'])) as ExportManifest
      if (parsed && Array.isArray(parsed.pages)) manifest = parsed
    } catch { /* malformed manifest → best-effort folder import */ }
  }
  const byDir = new Map<string, { oldId: string; title: string; published: boolean }>()
  for (const p of manifest?.pages ?? []) if (typeof p.dir === 'string') byDir.set(p.dir, p)

  // Every `<dir>/index.md` is a page, and so is a bare `<name>.md` (a ZIP of loose notes).
  // `<dir>/index.md` wins over a sibling `<dir>.md`. A `.md` inside an attachment folder stays an
  // attachment. The root `_home.md` is handled separately below.
  const pageDirs: string[] = []
  const bodyByDir = new Map<string, string>()
  const bareBodies = new Map<string, string>()
  for (const [name, bytes] of Object.entries(files)) {
    if (name === 'manifest.json') continue
    if (name.endsWith('/index.md')) {
      const dir = name.slice(0, -'/index.md'.length)
      pageDirs.push(dir)
      bodyByDir.set(dir, strFromU8(bytes))
    } else if (name === 'index.md') {
      pageDirs.push('')
      bodyByDir.set('', strFromU8(bytes))
    } else if (name.endsWith('.md') && name !== '_home.md' && !/(^|\/)(images|_home_images)\/[^/]+$/.test(name)) {
      bareBodies.set(name.slice(0, -'.md'.length), strFromU8(bytes))
    }
  }
  for (const [dir, body] of bareBodies) {
    if (bodyByDir.has(dir)) continue // index.md precedence
    pageDirs.push(dir)
    bodyByDir.set(dir, body)
  }

  // A node's own attachments = files directly under `<dir>/images/` (not a descendant page's images).
  function attachmentsFor(dir: string): ImportAttachment[] {
    const prefix = dir ? `${dir}/images/` : 'images/'
    const out: ImportAttachment[] = []
    for (const [name, bytes] of Object.entries(files)) {
      if (!name.startsWith(prefix)) continue
      const rest = name.slice(prefix.length)
      if (rest.includes('/') || rest === '') continue // only direct children of images/
      out.push({ relPath: `images/${rest}`, name: rest, bytes, mime: mimeFromName(rest) })
    }
    return out
  }

  const nodeByDir = new Map<string, ImportNode>()
  for (const dir of pageDirs) {
    const meta = byDir.get(dir)
    const markdown = bodyByDir.get(dir) ?? ''
    nodeByDir.set(dir, {
      dir,
      title: meta?.title ?? dirTitle(dir),
      markdown,
      published: meta ? meta.published : markdown.trim().length > 0,
      oldId: meta?.oldId ?? null,
      attachments: attachmentsFor(dir),
      children: [],
    })
  }

  // Without a manifest, a folder that holds pages is itself a page. Our own export needs none of
  // this: every page there is a directory.
  const folderPages = manifest
    ? new Map<string, string>()
    : addFolderPages(files, pageDirs, nodeByDir, opts.folderNameOf)
  const pageDirSet = new Set(pageDirs)

  // The nearest folder above the page that has a page. No match means a root page.
  function parentDirOf(dir: string): string | null {
    for (let at = dir.lastIndexOf('/'); at > 0; at = dir.lastIndexOf('/', at - 1)) {
      const folder = dir.slice(0, at)
      const owner = pageDirSet.has(folder) ? folder : folderPages.get(folder)
      if (owner !== undefined && owner !== dir) return owner
    }
    return null
  }
  const roots: ImportNode[] = []
  for (const dir of pageDirs) {
    const node = nodeByDir.get(dir)!
    const parent = parentDirOf(dir)
    if (parent != null && nodeByDir.has(parent)) nodeByDir.get(parent)!.children.push(node)
    else roots.push(node)
  }
  // The exporter writes the space home as `_home.md` with images under `_home_images/`.
  if (files['_home.md']) {
    const meta = byDir.get('_home')
    const markdown = strFromU8(files['_home.md']!)
    const homeAtts: ImportAttachment[] = []
    for (const [name, bytes] of Object.entries(files)) {
      if (!name.startsWith('_home_images/')) continue
      const rest = name.slice('_home_images/'.length)
      if (rest.includes('/') || rest === '') continue
      homeAtts.push({ relPath: `_home_images/${rest}`, name: rest, bytes, mime: mimeFromName(rest) })
    }
    roots.unshift({
      dir: '_home',
      title: meta?.title ?? '',
      markdown,
      published: meta ? meta.published : markdown.trim().length > 0,
      oldId: meta?.oldId ?? null,
      attachments: homeAtts,
      children: [],
      isHome: true,
    })
  }
  return { roots, hasManifest: manifest != null }
}

// ── Materializer ─────────────────────────────────────────────────────────────
// What an adapter could not represent. Each degradation carries a code and params so the UI can
// translate it. `what` is the English text for API consumers and the UI fallback. The
// `degradation-i18n` test checks every code has wording in both locales.
export const DEGRADATION_CODES = [
  'embedSizeDropped', 'noteEmbedBecameLink', 'blockRefDropped', 'headingAnchorDropped',
  'calloutTypeMapped', 'calloutExpanded', 'dataviewKeptAsSource', 'obsidianCommentKept',
  'inlineDataviewKept', 'rawHtmlKept', 'blockIdLeft', 'excalidrawCompressed',
  'excalidrawUnreadable', 'canvasNotImported', 'notionDatabaseFlattened',
  'confluenceStorageFormat', 'confluenceMacroNoEquivalent', 'mergedCellsFlattened',
  'emojiReplacedByName', 'linkOutsideExport', 'attachmentLinkMissing',
  'sourcePageLinkKept', 'docmostIconDropped',
  // Where a page ended up.
  'folderBecamePage', 'trashNotImported', 'nestingFlattened',
  // What the importer changed in a body.
  'titleHeadingRemoved', 'calloutTitleMoved', 'asideBecameCallout', 'calloutIconKeptAsLink',
  // Inside an HTML body.
  'tableCellFlattened', 'calloutBecameQuote', 'embeddedContentDropped',
  'confluenceTocDropped', 'confluenceCommentsDropped',
  // A single HTML or DOCX file.
  'htmlElementFlattened', 'remoteImageKept', 'docxImageUnsupported', 'docxContentDropped',
] as const
export type DegradationCode = typeof DEGRADATION_CODES[number]

export interface ImportDegradation {
  node: string // the node's title or dir
  code: DegradationCode
  what: string // English description, used for API output and as the UI fallback
  detail?: string // English detail (the UI builds its wording from `params`)
  /** the variables the wording interpolates: counts, link targets, file and macro names */
  params?: Record<string, string | number>
}

// Imports publish by default: the read view and the export show the published version, so drafts
// would make a successful import look empty. Shared by the sync and queued paths.
export const IMPORT_PUBLISHES_BY_DEFAULT = true
export const resolveImportPublish = (v: boolean | undefined): boolean => v ?? IMPORT_PUBLISHES_BY_DEFAULT

export interface ImportReport {
  degraded: ImportDegradation[]
  pagesCreated: number
  emptyPagesCreated: number // unpublished-source nodes created as empty drafts
  attachmentsImported: number
  attachmentsSkipped: { name: string; reason: string }[]
  // Nodes (with their subtrees) skipped because the tenant was over its storage quota. Reported
  // instead of thrown so the rest of the import is not rolled back.
  pagesSkipped: { title: string; reason: string }[]
  // Pages created and given a draft body, but not published because of the storage quota.
  // They stay as drafts.
  publishSkipped: { title: string; reason: string }[]
  deadCrossLinks: number // /p/<oldId> whose target was outside the import (left as-is → the dead-link UI marks it)
  published: number
  lossyTitles: boolean // no manifest → titles came from dir names
}

const ATTACHMENT_REF = /!\[([^\]]*)\]\(([^)\s]+)\)/g
/** The same shape without the leading `!`: a file link. */
const FILE_LINK = /\[([^\]]*)\]\(([^)\s]+)\)/g
/** Exports percent-encode spaces in asset paths, so the name has to be compared decoded. */
function decodeAttUrl(u: string): string { try { return decodeURIComponent(u) } catch { return u } }
const INTERNAL_LINK = /\/p\/([A-Za-z0-9_-]+)/g

interface Created { node: ImportNode; newId: string; attByRel: Map<string, string> }

// Re-upload one attachment with the storage-quota check and the content sniff a normal upload gets.
// Returns null when the quota refuses it.
async function importAttachment(
  db: TenantDb,
  storage: StorageDriver,
  args: { tenantId: string; plan: string; pageId: string; att: ImportAttachment },
): Promise<string | null> {
  const quota = resolveEntitlements(args.plan).maxStorageBytes
  if (isFinite(quota)) {
    const [{ used }] = await db.sql<[{ used: string }]>`
      SELECT COALESCE(SUM(size_bytes), 0)::text AS used FROM attachments WHERE tenant_id = ${args.tenantId} AND status = 'confirmed'`
    if (!decideAllowance(Number(used), quota).allowed) return null
  }
  const [{ id }] = await db.sql<[{ id: string }]>`SELECT gen_random_uuid()::text AS id`
  const s3Key = makeS3Key(args.tenantId, args.pageId, id, args.att.name)
  await storage.putObject(s3Key, args.att.bytes, args.att.mime)
  let inlineKind: string = 'none'
  try { inlineKind = sniffInlineKind(args.att.bytes) } catch { /* unreadable → none */ }
  await db.sql`
    INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status, size_bytes, confirmed_at, inline_kind)
    VALUES (${id}, ${args.tenantId}, ${args.pageId}, ${args.att.name}, ${args.att.mime}, ${s3Key}, 'confirmed', ${args.att.bytes.length}, now(), ${inlineKind})`
  return id
}

// Set a created page's draft body (the canonical Y.Text 'content') to the rewritten markdown. Publishing is a
// separate pass (see resolveImportPublish).
async function setDraftBody(db: TenantDb, pageId: string, markdown: string): Promise<void> {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, markdown)
  await db.sql`UPDATE pages SET ydoc = ${Buffer.from(Y.encodeStateAsUpdate(doc))}, updated_at = now() WHERE id = ${pageId}`
}

// Rewrite a node's body: image links → wks-attachment:<newId>, and /p/<oldId> → /p/<newId> for pages
// in this import. Links to pages outside the import are left as-is and counted.
function rewriteBody(
  markdown: string,
  attByRel: Map<string, string>,
  pageIdMap: Map<string, string>,
  report: ImportReport,
  // `[[Note]]` wikilinks, resolved against maps built once all ids are known.
  wiki?: { node: { title: string; dir: string }; selfHref: string; hrefByName: Map<string, string>; embedByName: Map<string, string> },
  notionHrefByHex?: ReadonlyMap<string, string>,
  /** Every node's attachments keyed by lower-cased file name, used as the cross-page fallback. */
  attByName?: ReadonlyMap<string, string>,
  docmost?: DocmostLinkMaps,
  outline?: OutlineLinkMaps,
): string {
  let md = markdown.replace(ATTACHMENT_REF, (m, alt: string, url: string) => {
    // Fall back to the by-name map: exports like Confluence keep images in one shared folder, and
    // a shared file is attached to only one page.
    const find = (u: string) => attByRel.get(u) ?? attByName?.get(decodeAttUrl(u).split('/').pop()?.toLowerCase() ?? '')
    const whole = find(url)
    if (whole) return `![${alt}](wks-attachment:${whole})`
    // `image.png#interface` is a display hint after the file name, which a file here does not take.
    const cut = url.indexOf('#')
    const newId = cut > 0 ? find(url.slice(0, cut)) : undefined
    if (!newId) return m
    report.degraded.push({ node: wiki?.node.title ?? '', code: 'embedSizeDropped',
      what: 'embed display size or caption dropped', detail: url, params: { target: url.slice(0, cut), label: url.slice(cut) } })
    return `![${alt}](wks-attachment:${newId})`
  })
  // Before the passes that write links to the new pages, or it would count those as dead.
  md = md.replace(INTERNAL_LINK, (m, oldId: string, offset: number) => {
    // Skip `/p/<id>` inside an absolute URL: it belongs to another site (e.g. a Docmost page that
    // was not exported) and is not a dead link of ours.
    let start = offset
    while (start > 0 && !/[\s()<>[\]]/.test(md[start - 1]!)) start--
    if (md.slice(start, offset).includes('://')) return m
    const newId = pageIdMap.get(oldId)
    if (newId) return `/p/${newId}`
    report.deadCrossLinks++
    return m
  })
  // Notion's page links come before file links: a database link ends in `.csv`, which the next pass would take
  // for the CSV file.
  if (notionHrefByHex && notionHrefByHex.size) {
    const r = rewriteNotionLinks(md, notionHrefByHex)
    md = r.markdown
    report.deadCrossLinks += r.deadLinks
  }
  // File links such as `[paper](attachments/paper.pdf)` become `wks-attachment:` links. This can only
  // happen here, once attachment ids exist, so unresolved file links are reported here too.
  md = md.replace(FILE_LINK, (m, text: string, url: string, offset: number) => {
    if (offset > 0 && md[offset - 1] === '!') return m // an image: the pass above owns it
    if (/^(https?:|mailto:|#|\/p\/|wks-attachment:)/i.test(url)) return m
    const newId = attByRel.get(url) ?? attByName?.get(decodeAttUrl(url).split('/').pop()?.toLowerCase() ?? '')
    if (newId) return `[${text}](wks-attachment:${newId})`
    const file = decodeAttUrl(url).split('/').pop() ?? url
    // Page files (.html, .md, .csv) are cross-links that a later pass resolves. They are not missing attachments.
    if (/\.[a-z0-9]{1,8}$/i.test(file) && !/\.(html?|md|markdown|csv)$/i.test(file)) {
      report.degraded.push({ node: wiki?.node.title ?? '', code: 'attachmentLinkMissing',
        what: 'link to an attached file the export does not carry', detail: file, params: { file } })
    }
    return m
  })
  if (docmost) {
    // Runs before the wikilink pass so `reportSourcePageLinks` sees the final body.
    const r = rewriteDocmostLinks(md, wiki?.node.dir ?? '', docmost)
    md = r.markdown
    report.deadCrossLinks += r.deadLinks
  }
  if (outline) {
    // Same ordering reason as the Docmost pass.
    const r = rewriteOutlineLinks(md, wiki?.node.dir ?? '', outline)
    md = r.markdown
    report.deadCrossLinks += r.deadLinks
  }
  if (wiki) {
    const r = rewriteWikilinks(md, wiki.node, { selfHref: wiki.selfHref, hrefByName: wiki.hrefByName, embedByName: wiki.embedByName })
    md = r.markdown
    report.deadCrossLinks += r.deadLinks
    report.degraded.push(...r.degraded)
  }
  if (wiki) reportSourcePageLinks(md, wiki, report)
  return md
}

// Markdown links still present after every rewrite pass.
const REMAINING_LINK = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g
/** Outline writes its own documents as `/doc/<slug>-<id>`. Nothing else in a Markdown export does. */
const OUTLINE_DOC_LINK = /^\/doc\/[0-9A-Za-z-_~]+$/

/**
 * Report links to pages in the archive that no pass resolved (e.g. relative file paths or Outline
 * `/doc/<id>` links in an archive read as a plain vault). Links to pages that are not in the
 * archive are already counted in `deadCrossLinks`. This only reports. Rewriting is the dialects' job.
 */
function reportSourcePageLinks(
  md: string,
  wiki: { node: { title: string; dir: string }; hrefByName: Map<string, string> },
  report: ImportReport,
): void {
  const seen = new Set<string>()
  for (const m of md.matchAll(REMAINING_LINK)) {
    if (m[1]) continue // an image: not a page link, and the attachment passes own it
    const url = m[3]!
    if (/^(https?:|mailto:|#|\/p\/|wks-attachment:)/i.test(url)) continue
    const known = OUTLINE_DOC_LINK.test(url) || wiki.hrefByName.has(linkKey(pageKeyOf(url, wiki.node.dir)))
    if (!known || seen.has(url)) continue
    seen.add(url)
    report.degraded.push({
      node: wiki.node.title,
      code: 'sourcePageLinkKept',
      what: 'link to a page in the export, left as written',
      detail: url,
      params: { target: url },
    })
  }
}

/**
 * A relative link's target as the page maps key them: archive-relative, no extension, lower-case.
 * Decoded first, since Docmost percent-encodes non-ASCII names in both paths and links.
 */
function pageKeyOf(url: string, fromDir: string): string {
  let path = url.split(/[?#]/)[0] ?? ''
  try { path = decodeURIComponent(path) } catch { /* a stray % is not an escape, so use it as written */ }
  path = path.replace(/\.(md|markdown|html?|csv)$/i, '').replace(/\/$/, '')
  const base = fromDir.includes('/') ? fromDir.slice(0, fromDir.lastIndexOf('/')).split('/') : []
  const out: string[] = path.startsWith('/') ? [] : base
  const parts = out.concat(path.split('/'))
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') { stack.pop(); continue }
    stack.push(part)
  }
  return stack.join('/').toLowerCase()
}

/** A page with text publishes unless its source was a draft. A folder page follows what is under it. */
function isPublishable(node: ImportNode): boolean {
  if (node.holdDraft) return false
  if (node.folder) return node.children.some(hasPublishable)
  return node.published && (node.markdown.trim() !== '' || !!node.titleStripped)
}
const hasPublishable = (node: ImportNode): boolean => isPublishable(node) || node.children.some(hasPublishable)

// Materialize an IR into pages in a space. Every node goes through `createPage`, so the usual `edit`
// check and creator grant apply. New ids are always allocated, and links are remapped once all ids exist.
// On any error, the pages created so far are deleted before the error propagates.
export async function materializeImport(
  deps: { db: TenantDb; fga: OpenFgaClient; storage: StorageDriver; driver: SearchDriver },
  ir: ImportIR,
  args: { tenantId: string; spaceId: string; userId: string; plan: string; parentPageId?: string | null; publish?: boolean; onProgress?: (done: number) => void },
): Promise<ImportReport> {
  const { db, fga, storage, driver } = deps
  const report: ImportReport = {
    degraded: [], pagesCreated: 0, emptyPagesCreated: 0, attachmentsImported: 0, attachmentsSkipped: [],
    pagesSkipped: [], publishSkipped: [], deadCrossLinks: 0, published: 0, lossyTitles: !ir.hasManifest,
  }
  const created: Created[] = []
  const pageIdMap = new Map<string, string>() // oldId → newId (cross-link remap)

  try {
    // Pass 1: create every page and re-upload its attachments.
    // `depth` is the depth the new page gets (a top-level page is 0).
    async function createNode(node: ImportNode, parentId: string | null, depth: number): Promise<void> {
      // A home node with no manifest title is named after the target space.
      let title = node.title
      if (node.isHome && !title) {
        const [sp] = await db.sql<[{ name: string }?]>`SELECT name FROM spaces WHERE id = ${args.spaceId}`
        title = sp?.name ?? 'Home'
      }
      let page: { id: string }
      try {
        page = await createPage(db, fga, driver, { tenantId: args.tenantId, spaceId: args.spaceId, userId: args.userId, title, parentId, plan: args.plan })
      } catch (e) {
        // Over quota: skip this node and its subtree, and keep importing the rest.
        if ((e as { code?: string }).code === 'storage_quota') {
          report.pagesSkipped.push({ title: title || '(untitled)', reason: 'storage quota' })
          return
        }
        throw e
      }
      // Set the home pointer only when the space has none, and only for a space-level import.
      if (node.isHome && parentId == null) {
        await db.sql`UPDATE spaces SET home_page_id = ${page.id} WHERE id = ${args.spaceId} AND home_page_id IS NULL`
      }
      report.pagesCreated++
      if (!node.folder && (!node.published || node.markdown.trim() === '')) report.emptyPagesCreated++
      if (node.oldId) pageIdMap.set(node.oldId, page.id)
      const attByRel = new Map<string, string>()
      for (const att of node.attachments) {
        const newId = await importAttachment(db, storage, { tenantId: args.tenantId, plan: args.plan, pageId: page.id, att })
        if (newId) { attByRel.set(att.relPath, newId); report.attachmentsImported++ }
        else report.attachmentsSkipped.push({ name: att.name, reason: 'storage quota' })
      }
      created.push({ node, newId: page.id, attByRel })
      // Progress counts pass 1, which is where nearly all the time goes.
      args.onProgress?.(created.length)
      // A page at the depth limit takes no children, so they go beside it instead of failing the import.
      const full = depth >= MAX_PAGE_DEPTH && parentId != null
      for (const child of node.children) {
        if (full) {
          report.degraded.push({ node: child.title, code: 'nestingFlattened',
            what: 'page moved up: nested too deeply', detail: title, params: { parent: title } })
        }
        await createNode(child, full ? parentId : page.id, full ? depth : depth + 1)
      }
    }
    const rootDepth = args.parentPageId ? (await ancestorDepth(db.sql, args.parentPageId)) + 1 : 0
    for (const root of ir.roots) await createNode(root, args.parentPageId ?? null, rootDepth)

    // Wikilink maps, keyed by path: `resolveVaultPath` matches names and partial paths against them.
    // Applied to every source. Archives without wikilinks are unaffected.
    const hrefByName = new Map<string, string>()
    for (const c of created) {
      if (c.node.synthetic) continue
      const full = linkKey(c.node.dir)
      if (full) hrefByName.set(full, `/p/${c.newId}`)
    }
    // Some dialects give a page a second key its links use.
    for (const c of created) {
      const ref = c.node.synthetic ? '' : linkKey(c.node.sourceRef ?? '')
      if (ref && ref !== linkKey(noteNameOf(c.node.dir)) && !hrefByName.has(ref)) hrefByName.set(ref, `/p/${c.newId}`)
    }
    // Vaults keep attachments in one shared folder, so the embed map spans every node's attachments.
    const embedByName = new Map<string, string>()
    // The same index as bare ids, for the Markdown-image rewrite in rewriteBody.
    const attByName = new Map<string, string>()
    for (const c of created) {
      for (const [rel, attId] of c.attByRel) {
        const fileName = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
        // A page's own files are named relative to its folder, shared ones from the root.
        const path = c.node.dir && rel.startsWith('images/') ? `${c.node.dir}/${rel}` : rel
        if (fileName) embedByName.set(linkKey(path), `![${fileName}](wks-attachment:${attId})`)
        if (fileName && !attByName.has(fileName)) attByName.set(fileName, attId)
      }
    }

    // Docmost refers to a page by its archive path, or by `slugId` in a full URL.
    const docmostHrefByPath = new Map<string, string>()
    const docmostHrefBySlug = new Map<string, string>()
    let isDocmost = false
    for (const c of created) {
      if (c.node.docmostSlug === undefined) continue
      isDocmost = true
      const key = docmostKey(c.node.dir)
      if (key && !docmostHrefByPath.has(key)) docmostHrefByPath.set(key, `/p/${c.newId}`)
      if (c.node.docmostSlug && !docmostHrefBySlug.has(c.node.docmostSlug)) {
        docmostHrefBySlug.set(c.node.docmostSlug, `/p/${c.newId}`)
      }
    }
    const docmostMaps = isDocmost ? { hrefByPath: docmostHrefByPath, hrefBySlug: docmostHrefBySlug } : undefined

    // Outline refers to a page by its archive path, or by document id in an unrewritten `/doc/` URL.
    const outlineHrefByPath = new Map<string, string>()
    const outlineHrefByDocId = new Map<string, string>()
    for (const c of created) {
      const key = outlineKey(c.node.dir)
      if (key && !outlineHrefByPath.has(key)) outlineHrefByPath.set(key, `/p/${c.newId}`)
      const id = c.node.outlineDocId
      if (id && !outlineHrefByDocId.has(id)) outlineHrefByDocId.set(id, `/p/${c.newId}`)
    }
    const outlineMaps = created.some((c) => c.node.outlineDocId !== undefined)
      ? { hrefByPath: outlineHrefByPath, hrefByDocId: outlineHrefByDocId }
      : undefined

    // Notion's links point at the 32-hex id in a filename, so the map is keyed on that.
    const notionHrefByHex = new Map<string, string>()
    for (const c of created) {
      const hex = c.node.notionHex
      if (hex && !notionHrefByHex.has(hex)) notionHrefByHex.set(hex, `/p/${c.newId}`)
    }

    // Pass 2: rewrite each body, set the draft, and optionally publish.
    for (const c of created) {
      const nodeTitle = c.node.title || c.node.dir
      report.degraded.push(...detectVaultDegradations({ title: nodeTitle, markdown: c.node.markdown }))
      // Convert callouts before the link rewrite so links inside them get resolved too.
      const calls = convertVaultCallouts(c.node.markdown, { title: nodeTitle })
      c.node.markdown = calls.markdown
      report.degraded.push(...calls.degraded)
      // A `.excalidraw.md` note becomes a drawing.
      if (c.node.excalidrawNote) {
        const drawing = convertExcalidrawNote(c.node.markdown, { title: nodeTitle })
        c.node.markdown = drawing.markdown
        report.degraded.push(...drawing.degraded)
      }
      const md = rewriteBody(c.node.markdown, c.attByRel, pageIdMap, report, {
        node: { title: c.node.title || c.node.dir, dir: c.node.dir }, selfHref: `/p/${c.newId}`, hrefByName, embedByName,
      }, notionHrefByHex, attByName, docmostMaps, outlineMaps)
      await setDraftBody(db, c.newId, md)
      if (args.publish && isPublishable(c.node)) {
        try {
          // No `mentions`: imported text is not the importer's, and re-importing an export would
          // otherwise email everyone it mentions.
          await publishPage(db, fga, driver, storage, { pageId: c.newId, subject: `user:${args.userId}`, createdBy: `user:${args.userId}`, plan: args.plan })
          report.published++
        } catch (e) {
          // Over quota: keep the page as a draft instead of rolling back the whole import.
          if ((e as { code?: string }).code === 'storage_quota') {
            report.publishSkipped.push({ title: c.node.title || c.node.dir || '(untitled)', reason: 'storage quota' })
          } else {
            throw e
          }
        }
      }
    }
    return report
  } catch (e) {
    // Roll back: delete every page created so far (rows, tuples, search index). Uploaded S3 objects
    // are left unreferenced for GC to reclaim.
    for (const c of created.reverse()) {
      await deletePage(db, fga, driver, { pageId: c.newId, userId: args.userId }).catch(() => {})
    }
    throw e
  }
}

/**
 * The source formats the importer understands. The docs-coverage test reads this list, and
 * `ImportSourceKind` is derived from it.
 *
 * `detect` is the archive fingerprint where one exists. `native` is recognised by its manifest, and
 * `obsidian` is the fallback for a Markdown folder with no other fingerprint.
 */
export const IMPORT_ADAPTERS = [
  { id: 'native', detect: null },
  { id: 'obsidian', detect: null },
  { id: 'notion', detect: (names: string[]) => looksLikeNotionExport(names) },
  { id: 'confluence', detect: (names: string[]) => looksLikeConfluenceExport(names) },
  { id: 'docmost', detect: (names: string[]) => looksLikeDocmostExport(names) },
  // Outline's fingerprint needs file bodies, so prepareImport checks it directly.
  { id: 'outline', detect: null },
  // Single-file imports, detected by `sniffImportFile` in ./file-import.ts.
  { id: 'file-md', detect: null },
  { id: 'file-html', detect: null },
  { id: 'file-docx', detect: null },
] as const

export type ImportSourceKind = (typeof IMPORT_ADAPTERS)[number]['id']

/**
 * Whether this archive matches one adapter's fingerprint. Not a first-match search: prepareImport
 * checks fingerprints at different stages, and that order decides archives that match two.
 */
export function matchesAdapter(id: ImportSourceKind, fileNames: string[]): boolean {
  return IMPORT_ADAPTERS.find((a) => a.id === id)?.detect?.(fileNames) ?? false
}

// The read-only half of an import. Cheap and side-effect free, so the route can count nodes and
// choose between a synchronous import and a background job.
export interface PreparedImport {
  ir: ImportIR
  /** The detected source format. `native` is our own export. */
  sourceKind: ImportSourceKind
  /** Degradations found while reading the archive, merged into the final report. */
  extraDegradations: ImportDegradation[]
  /** Pages this archive would create, compared against the background-job threshold. */
  nodeCount: number
}

export function prepareImport(archive: Uint8Array): PreparedImport {
  return prepareFiles(streamingUnzip(archive))
}

/**
 * Prepare an import from already-inflated entries. Single-file imports pass a one-page entry map so
 * they share the archive pipeline.
 */
export function prepareFiles(
  entries: Record<string, Uint8Array>,
  /** `comments: false` for text converted from another format, where `%%` means nothing. */
  opts: { comments?: boolean } = {},
): PreparedImport {
  let files = entries
  let sourceKind: PreparedImport['sourceKind'] = 'native'
  // Confluence: convert each `.html` to a `.md` of the same name first, so the rest of the pipeline
  // only sees Markdown and no raw HTML reaches a page body.
  let confluence: ConfluenceArchive | null = null
  if (matchesAdapter('confluence', Object.keys(files))) {
    sourceKind = 'confluence'
    confluence = convertConfluenceArchive(files)
    files = confluence.files
  }
  // Docmost: attachment paths contain an empty segment (`Handbook//files/…`), collapsed before the
  // tree is built.
  const docmostDegradations: ImportDegradation[] = []
  let docmostManifest = parseDocmostManifest('')
  if (matchesAdapter('docmost', Object.keys(files))) {
    sourceKind = 'docmost'
    const manifestBytes = files[DOCMOST_MANIFEST]
    if (manifestBytes) docmostManifest = parseDocmostManifest(strFromU8(manifestBytes))
    files = collapseEmptySegments(files).files
    delete files[DOCMOST_MANIFEST]
  }
  // Outline: its fingerprint is a link shape in the bodies, since its layout looks like a vault.
  // Only checked when no other dialect matched: a Notion export has the same link shape.
  if (sourceKind === 'native' && !matchesAdapter('notion', Object.keys(files)) && looksLikeOutlineExport(Object.keys(files), (p) => {
    const b = files[p]
    return b ? strFromU8(b) : ''
  })) {
    sourceKind = 'outline'
  }
  // Trashed notes, tool settings and archiver litter are not content. The trash is reported.
  const trashed = Object.keys(files).filter((p) => isIgnoredPath(p) && p.split('/').includes('.trash') && /\.md$/i.test(p)).length
  files = Object.fromEntries(Object.entries(files).filter(([p]) => !isIgnoredPath(p)))
  const isNotion = matchesAdapter('notion', Object.keys(files))
  // Written into the entries before the tree is built, so a database nests like any other page.
  const databases = isNotion ? databasesToPages(files) : []
  const ir = buildIR(files, isNotion ? { folderNameOf: notionFolderName } : {})
  if (ir.roots.length === 0) throw new ImportInvalidError('archive has no importable pages')
  const csvDegradations: ImportDegradation[] = []
  // The note name is what `[[…]]` refers to, so it is the default sourceRef.
  const nodes = walkNodes(ir.roots)
  for (const node of nodes) {
    node.sourceRef ??= noteNameOf(node.dir)
    // Flagged here because the tree builder strips the `.excalidraw` part of the name.
    if (isExcalidrawNote(`${node.dir}.md`) || isExcalidrawNote(`${node.dir}/index.md`)) node.excalidrawNote = true
  }

  if (confluence) ir.roots = confluenceTree(nodes, confluence, files)

  // Outline document ids only appear in links (`/doc/<slug>-<id>`). Match each link's slug, which is
  // also the file name, against the tree to learn each node's id.
  if (sourceKind === 'outline') {
    // `null` marks an Outline node with no id-based links. materializeImport keys off the field.
    for (const n of nodes) n.outlineDocId = null
    for (const path of Object.keys(files)) {
      const bytes = files[path]
      if (!bytes || !/\.(md|markdown)$/i.test(path)) continue
      for (const target of outlineLinkTargets(strFromU8(bytes))) {
        const docId = outlineDocIdOf(target)
        if (!docId) continue
        // No match means the document is outside the export.
        const slug = safeDecodeOnce(target).replace(/^.*\/doc\//, '').replace(new RegExp(`-?${docId}.*$`), '')
        for (const n of nodes) {
          if (!slug) break
          const name = outlineKey(n.dir).split('/').pop() ?? ''
          if (name === slug.toLowerCase()) { n.outlineDocId = docId; break }
        }
      }
    }
  }

  // Notion: detected by the 32-hex id suffix on file names.
  if (isNotion) {
    sourceKind = 'notion'
    for (const node of nodes) {
      const { title, hex } = splitNotionName(noteNameOf(node.dir))
      node.notionHex = hex
      // Strip the id from the title but keep it as the link key.
      if (hex && title) node.title = title
    }
    for (const db of databases) {
      const node = nodes.find((n) => n.dir === db.dir)
      if (!node) continue
      // The table is the page. The CSV stays with it, since a table cell cannot hold a line break.
      node.published = true
      node.attachments.push({ relPath: db.csvPath, name: baseName(db.csvPath), bytes: files[db.csvPath]!, mime: 'text/csv' })
      csvDegradations.push(databaseDegradation(node.title, db.rows))
    }
  }
  if (sourceKind === 'docmost') {
    for (const node of nodes) {
      // The leading heading holds the full title (file names drop `/`), so use it and remove it.
      const { title, body } = splitDocmostTitle(node.markdown)
      if (title) { node.title = title; node.markdown = body }
      // Make attachment refs archive-relative so attachSharedFiles can match them by path.
      node.markdown = absolutizeAttachmentRefs(node.markdown, node.dir)
      const meta = docmostManifest.pages.get(docmostKey(node.dir))
      node.docmostSlug = meta?.slugId ?? null
      // Docmost links by archive path.
      node.sourceRef = docmostKey(node.dir)
      if (meta?.icon) docmostDegradations.push(iconDegradation(node.title || node.dir, meta.icon))
    }
  }
  // Notion's callouts arrive as `<aside>`.
  const asideDegradations: ImportDegradation[] = []
  if (sourceKind === 'notion') {
    for (const node of walkNodes(ir.roots)) {
      const converted = convertNotionAsides(node.markdown, { title: node.title })
      node.markdown = converted.markdown
      asideDegradations.push(...converted.degraded)
    }
  }
  // Our own export writes bodies as they are, so only other sources repeat the title.
  const titleDegradations = ir.hasManifest ? [] : dropRepeatedTitles(nodes)
  // Files not already claimed by a page become shared attachments, so `![[file]]` can resolve.
  const claimed = new Set<string>()
  for (const node of nodes) {
    for (const att of node.attachments) {
      claimed.add(att.relPath)
      claimed.add(node.dir ? `${node.dir}/${att.relPath}` : att.relPath)
    }
    if (node.dir) claimed.add(`${node.dir}/index.md`), claimed.add(`${node.dir}.md`)
  }
  const shared = vaultAttachments(files, { claimed, mimeOf: mimeFromName })
  attachSharedFiles(nodes, ir.roots[0], shared)
  // No manifest and no other fingerprint: treat it as a plain Markdown folder.
  if (sourceKind === 'native' && !ir.hasManifest) sourceKind = 'obsidian'
  // The sources whose files a person may have written in Obsidian.
  const commentDegradations = opts.comments !== false && ['obsidian', 'notion', 'outline'].includes(sourceKind)
    ? holdCommentedPages(walkNodes(ir.roots))
    : []
  return {
    ir,
    sourceKind,
    // Canvas files are not imported, so report them.
    extraDegradations: [
      ...walkNodes(ir.roots).filter((n) => n.folder && files[`${n.dir}.md`] === undefined && files[`${n.dir}/index.md`] === undefined)
        .map((n): ImportDegradation => ({
          node: n.title, code: 'folderBecamePage', what: 'folder became a page', detail: n.dir, params: { folder: n.dir },
        })),
      ...(trashed ? [{ node: '.trash', code: 'trashNotImported', what: 'notes in the trash were not imported',
        detail: `${trashed} note(s)`, params: { count: trashed } } satisfies ImportDegradation] : []),
      ...commentDegradations, ...titleDegradations, ...asideDegradations, ...csvDegradations, ...(confluence?.degraded ?? []), ...docmostDegradations, ...canvasDegradations(Object.keys(files)),
    ],
    // Counted after the Notion branch, which can add a database root of its own.
    nodeCount: walkNodes(ir.roots).length,
  }
}

/**
 * Give each Confluence page its title, its files and its place. The export writes every page in one
 * folder, so the tree comes from the pages themselves. Returns the roots. Files given to a page are
 * taken out of `files`, which leaves the ones no page owns.
 */
function confluenceTree(nodes: readonly ImportNode[], archive: ConfluenceArchive, files: Record<string, Uint8Array>): ImportNode[] {
  const byDir = new Map(nodes.map((n) => [n.dir, n]))
  const orderOf = (n: ImportNode) => archive.pages.get(n.dir)?.order ?? 0
  const parentOf = (dir: string): ImportNode | undefined => byDir.get(archive.pages.get(dir)?.parent ?? '')
  const roots: ImportNode[] = []
  for (const node of nodes) node.children = []
  for (const node of [...nodes].sort((a, b) => orderOf(a) - orderOf(b))) {
    const page = archive.pages.get(node.dir)
    if (page) {
      node.title = page.title
      node.oldId = page.ref
      for (const f of page.files) {
        const bytes = files[f.path]
        if (!bytes) continue
        node.attachments.push({ relPath: f.relPath, name: f.name, bytes, mime: mimeFromName(f.path) })
        delete files[f.path]
      }
    }
    // A page whose ancestors lead back to it has no place in the tree, so it stays at the top.
    const seen = new Set([node.dir])
    let above = parentOf(node.dir)
    while (above && !seen.has(above.dir)) { seen.add(above.dir); above = parentOf(above.dir) }
    const parent = above ? undefined : parentOf(node.dir)
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

/**
 * Turn each Notion database (`<name> <hex>.csv` beside a folder of row pages) into a `.md` entry holding
 * a GFM table, appended to the page of that name when there is one. Views, filters and sorts are lost.
 * When both the view CSV and `_all.csv` exist, only `_all` (every row) is used. A CSV without an id in
 * its name is a file someone attached, and stays one.
 */
function databasesToPages(files: Record<string, Uint8Array>): { dir: string; csvPath: string; rows: number }[] {
  const out: { dir: string; csvPath: string; rows: number }[] = []
  const csvPaths = Object.keys(files).filter((p) => /\.csv$/i.test(p))
  const supersededByAll = new Set(csvPaths.filter((p) => csvPaths.includes(p.replace(/\.csv$/i, '_all.csv'))))
  for (const csvPath of csvPaths) {
    const dir = csvPath.replace(/(_all)?\.csv$/i, '')
    if (supersededByAll.has(csvPath) || !splitNotionName(baseName(dir)).hex) continue
    const rows = parseCsv(strFromU8(files[csvPath]!))
    const target = files[`${dir}/index.md`] ? `${dir}/index.md` : `${dir}.md`
    const above = files[target] ? strFromU8(files[target]!).trimEnd() : ''
    const table = `${csvToMarkdownTable(rows)}\n`
    files[target] = strToU8(above ? `${above}\n\n${table}` : table)
    out.push({ dir, csvPath, rows: Math.max(0, rows.length - 1) })
  }
  return out
}

/**
 * Keep every page with a `%%` comment as a draft. Imports publish by default, and a comment is text the
 * author never showed to readers. The text is left as written.
 */
function holdCommentedPages(nodes: readonly ImportNode[]): ImportDegradation[] {
  const out: ImportDegradation[] = []
  for (const node of nodes) {
    // A drawing the importer can read is replaced by its scene, `%%` markers and all.
    if (node.excalidrawNote && convertExcalidrawNote(node.markdown, node).degraded.length === 0) continue
    if (!hasObsidianComment(node.markdown)) continue
    node.holdDraft = true
    out.push({ node: node.title, code: 'obsidianCommentKept', what: 'left as a draft because it has %% comments' })
  }
  return out
}

/** Remove the heading that repeats a page's title, which the page already shows. */
export function dropRepeatedTitles(nodes: readonly ImportNode[]): ImportDegradation[] {
  const out: ImportDegradation[] = []
  for (const node of nodes) {
    const body = withoutRepeatedTitle(node.markdown, node.title)
    if (body === null) continue
    node.markdown = body
    node.titleStripped = true
    out.push({ node: node.title, code: 'titleHeadingRemoved', what: 'heading that repeats the page title removed' })
  }
  return out
}

/**
 * Attach each shared file to the first page whose body references it, so deleting one unrelated
 * page does not delete every shared image. Other pages still resolve it by name. Unreferenced files
 * go on the first root so they are not dropped.
 */
function attachSharedFiles(
  nodes: readonly ImportNode[],
  fallback: ImportNode | undefined,
  shared: readonly ImportAttachment[],
): void {
  if (!shared.length) return
  // Lowercase each body only once.
  const bodies = nodes.map((n) => ({ node: n, text: n.markdown.toLowerCase() }))
  for (const att of shared) {
    const rel = att.relPath.toLowerCase()
    const name = att.name.toLowerCase()
    // Match the path first, since two folders can both hold `image.png`.
    const owner = bodies.find((b) => b.text.includes(rel))?.node
      ?? bodies.find((b) => b.text.includes(name))?.node
      ?? fallback
    owner?.attachments.push(att)
  }
}

// The writing half, shared by the synchronous route and the background job.
export async function runPreparedImport(
  deps: { db: TenantDb; fga: OpenFgaClient; storage: StorageDriver; driver: SearchDriver },
  prepared: PreparedImport,
  args: { tenantId: string; spaceId: string; userId: string; plan: string; parentPageId?: string | null; publish?: boolean; onProgress?: (done: number) => void },
): Promise<ImportReport> {
  const report = await materializeImport(deps, prepared.ir, args)
  report.degraded.push(...prepared.extraDegradations)
  // `lossyTitles` only applies to our own export missing its manifest. Third-party exports never
  // have one and their file names are the real titles.
  if (prepared.sourceKind !== 'native') report.lossyTitles = false
  return report
}

// Unzip, build the IR and materialize it.
export async function importArchive(
  deps: { db: TenantDb; fga: OpenFgaClient; storage: StorageDriver; driver: SearchDriver },
  archive: Uint8Array,
  args: { tenantId: string; spaceId: string; userId: string; plan: string; parentPageId?: string | null; publish?: boolean },
): Promise<ImportReport> {
  return runPreparedImport(deps, prepareImport(archive), args)
}
