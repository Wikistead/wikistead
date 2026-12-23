// The Docmost export (as produced by Docmost 0.95.0). Quirks of real archives:
//
//   1. Zip entry names are raw bytes, while links and manifest keys are percent-encoded. Both sides
//      are decoded before comparison.
//   2. Links and manifest keys encode duplicate-title suffixes differently (`%281%29` vs `(1)`), so
//      only the decoded form matches.
//   3. File names drop `/` from titles (`A / B` → `A  B.md`). The real title is the leading `# ` heading.
//
// Links are either relative paths or full URLs `…/s/<space>/p/<slugId>`, resolved via the manifest.
import type { ImportDegradation } from './index.js'

export const DOCMOST_MANIFEST = 'docmost-metadata.json'

/** One page as the manifest describes it, keyed by decoded archive path. */
export interface DocmostPageMeta {
  pageId: string
  slugId: string
  icon: string | null
  parentPath: string | null
}

/**
 * True when this archive is a Docmost export, detected by the manifest's file name. Detection only
 * sees entry names, and the manifest's `source` field is checked when it is parsed.
 */
export function looksLikeDocmostExport(paths: readonly string[]): boolean {
  return paths.includes(DOCMOST_MANIFEST)
}

/** A percent-decoded path, or the original when it holds a stray `%` that is not an escape. */
export function safeDecodePath(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** The comparison key for links and manifest paths: decoded, extension removed, lower-cased. */
export function docmostKey(path: string): string {
  return safeDecodePath(path).replace(/\.(md|markdown)$/i, '').replace(/^\/+/, '').toLowerCase()
}

export interface DocmostManifest {
  version: string | null
  pages: Map<string, DocmostPageMeta>
}

/** Read the manifest, keyed by decoded path. A file that is not Docmost's own returns no pages. */
export function parseDocmostManifest(text: string): DocmostManifest {
  const empty: DocmostManifest = { version: null, pages: new Map() }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return empty }
  if (!parsed || typeof parsed !== 'object') return empty
  const obj = parsed as { source?: unknown; version?: unknown; pages?: unknown }
  if (obj.source !== 'docmost') return empty
  const pages = new Map<string, DocmostPageMeta>()
  if (obj.pages && typeof obj.pages === 'object') {
    for (const [path, raw] of Object.entries(obj.pages as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') continue
      const p = raw as Record<string, unknown>
      pages.set(docmostKey(path), {
        pageId: typeof p.pageId === 'string' ? p.pageId : '',
        slugId: typeof p.slugId === 'string' ? p.slugId : '',
        icon: typeof p.icon === 'string' ? p.icon : null,
        parentPath: typeof p.parentPath === 'string' ? p.parentPath : null,
      })
    }
  }
  return { version: typeof obj.version === 'string' ? obj.version : null, pages }
}

/**
 * Collapse the empty path segment in Docmost attachment entries (`Handbook//files/<id>/<name>`).
 * A filesystem would fold it, but the importer matches entry names as strings.
 */
export function collapseEmptySegments(files: Record<string, Uint8Array>): { files: Record<string, Uint8Array>; collapsed: number } {
  const out: Record<string, Uint8Array> = {}
  let collapsed = 0
  for (const [name, bytes] of Object.entries(files)) {
    const fixed = name.replace(/\/{2,}/g, '/')
    if (fixed !== name) collapsed++
    // First one wins if both spellings exist.
    if (!(fixed in out)) out[fixed] = bytes
  }
  return { files: out, collapsed }
}

/**
 * Take the title from a leading `# ` heading (the only place the full title survives) and return the
 * body without it. A body that does not start with a heading is returned unchanged.
 */
export function splitDocmostTitle(markdown: string): { title: string | null; body: string } {
  const m = /^﻿?#[ \t]+([^\n]+?)[ \t]*(?:\n|$)/.exec(markdown)
  if (!m) return { title: null, body: markdown }
  const title = m[1]!.trim()
  if (!title) return { title: null, body: markdown }
  return { title, body: markdown.slice(m[0].length).replace(/^\n+/, '') }
}

// The leading `!` is captured so embeds are left to the attachment passes.
const MD_LINK = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g
/** Docmost's own page URL, as it appears when the link's target was not part of the export. */
const DOCMOST_PAGE_URL = /(?:^|\/)s\/[^/]+\/p\/([0-9A-Za-z_-]+)$/

export interface DocmostLinkMaps {
  /** decoded archive key (see `docmostKey`) → `/p/<newId>` */
  hrefByPath: ReadonlyMap<string, string>
  /** manifest `slugId` → `/p/<newId>`, for the links written as a full URL */
  hrefBySlug: ReadonlyMap<string, string>
}

/**
 * Rewrite Docmost's links using maps built once every page id is known. Unresolved relative links
 * are left as written and counted. Absolute URLs to pages outside the export are left uncounted.
 */
export function rewriteDocmostLinks(
  markdown: string,
  fromDir: string,
  maps: DocmostLinkMaps,
): { markdown: string; deadLinks: number } {
  let deadLinks = 0
  const out = markdown.replace(MD_LINK, (whole, bang: string, label: string, target: string) => {
    if (bang) return whole // an embed, handled by the attachment passes
    if (/^(mailto:|#|\/p\/|wks-attachment:)/i.test(target)) return whole
    const [pathPart = ''] = target.split(/[?#]/)
    const slug = DOCMOST_PAGE_URL.exec(safeDecodePath(pathPart))?.[1]
    if (slug) {
      const bySlug = maps.hrefBySlug.get(slug)
      return bySlug ? `[${label}](${bySlug})` : whole // a page outside the export: not a dead link
    }
    if (/^https?:/i.test(target)) return whole
    const href = maps.hrefByPath.get(resolveRelative(pathPart, fromDir))
    if (!href) { deadLinks++; return whole }
    return `[${label}](${href})`
  })
  return { markdown: out, deadLinks }
}

/**
 * Rewrite attachment references (`files/<id>/<name>`, relative to the page's folder) to their decoded
 * archive paths. Matching by file name alone would mix up same-named attachments on different pages.
 */
export function absolutizeAttachmentRefs(markdown: string, nodeDir: string): string {
  const folder = nodeDir.includes('/') ? nodeDir.slice(0, nodeDir.lastIndexOf('/')) : ''
  return markdown.replace(MD_LINK, (whole, bang: string, label: string, target: string) => {
    if (/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(target)) return whole
    const decoded = safeDecodePath(target)
    if (!/^files\//.test(decoded)) return whole
    return `${bang}[${label}](${folder ? `${folder}/${decoded}` : decoded})`
  })
}

/** Resolve a link target against the directory of the file it was written in, as a comparison key. */
export function resolveRelative(target: string, fromDir: string): string {
  const decoded = docmostKey(target)
  if (target.startsWith('/')) return decoded
  const base = fromDir.includes('/') ? fromDir.slice(0, fromDir.lastIndexOf('/')).split('/') : []
  const stack: string[] = []
  for (const part of [...base, ...decoded.split('/')]) {
    if (!part || part === '.') continue
    if (part === '..') { stack.pop(); continue }
    stack.push(part)
  }
  return stack.join('/').toLowerCase()
}

/** Page icons are not imported, which is reported per page. */
export function iconDegradation(node: string, icon: string): ImportDegradation {
  return {
    node,
    code: 'docmostIconDropped',
    what: 'page icon not imported',
    detail: icon,
    params: { icon },
  }
}
