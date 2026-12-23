// The Outline Markdown export (as produced by Outline 1.9.2). Quirks of real archives:
//
//   1. Links are percent-encoded twice, entry names once. A `/` in a title becomes `%2F` in the file
//      name, and the link encodes that `%` again (`%252F`). Decode links exactly once.
//   2. Links the exporter failed to rewrite stay as `/doc/<id>` or `/doc/<slug>-<id>`. Both are handled.
//   3. Absolute internal links come out with the host glued to a relative path
//      (`http://localhost:3400./Handbook/Onboarding.md`), which are recognised and resolved.
//
// There is no manifest, so detection relies on link shapes (see `looksLikeOutlineExport`).

/** A percent-decoded path, or the original when it holds a stray `%` that is not an escape. */
export function safeDecodeOnce(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/**
 * The comparison key for an archive path: extension removed, lower-cased. Not decoded, so an
 * escaped `%2F` in a title never becomes a path separator.
 */
export function outlineKey(path: string): string {
  return path.replace(/\.(md|markdown)$/i, '').toLowerCase()
}

/**
 * The same key for a link target. Links are encoded one level deeper than entry names, so decoding
 * once lands on the entry name as written. Decoding the entry side too would turn `%2F` into a real
 * separator, letting `..` walk across it and merging distinct titles.
 */
export function outlineLinkKey(target: string): string {
  return outlineKey(safeDecodeOnce(target))
}

/** Outline's own document URL, in both the shape it writes and the bare one it also accepts. */
const OUTLINE_DOC_URL = /(?:^|\/)doc\/(?:[0-9A-Za-z\-_~]*-)?([0-9A-Za-z]{10,15})(?:$|[/?#])/

/**
 * True when this archive looks like an Outline Markdown export. The folder layout matches an
 * Obsidian vault, so detection looks for Outline-style links instead: a relative `.md` path present
 * in the archive, or a `/doc/` URL. An export without internal links imports as plain Markdown,
 * which gives the same pages.
 */
export function looksLikeOutlineExport(paths: readonly string[], bodyOf: (p: string) => string): boolean {
  const md = paths.filter((p) => /\.(md|markdown)$/i.test(p))
  if (md.length === 0) return false
  const keys = new Set(md.map((p) => outlineKey(p)))
  for (const p of md) {
    const body = bodyOf(p)
    if (/\[\[/.test(body)) return false // a vault: its own dialect owns this archive
    // Three capture groups: `!`, label, target.
    for (const [, , , target] of body.matchAll(MD_LINK)) {
      if (!target) continue
      if (OUTLINE_DOC_URL.test(safeDecodeOnce(target))) return true
      if (/^(https?:|mailto:|#)/i.test(target)) continue
      if (!/\.(md|markdown)$/i.test(target.split(/[?#]/)[0] ?? '')) continue
      if (keys.has(resolveOutlineRelative(target, dirOf(p)))) return true
    }
  }
  return false
}

// This dialect reports no degradations: the Markdown export carries no per-document metadata.
// Attachments, the HTML/TextBundle/JSON formats and emoji in titles have not been examined.
const MD_LINK = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g

/** The directory a link in this file is written relative to. */
export function dirOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i === -1 ? '' : path.slice(0, i)
}

/** Resolve a link target against the directory of the file it was written in, as a comparison key. */
export function resolveOutlineRelative(target: string, fromDir: string): string {
  const decoded = outlineLinkKey(target.split(/[?#]/)[0] ?? '')
  if (decoded.startsWith('/')) return decoded.replace(/^\/+/, '')
  // Reduce `fromDir` the same way, since the map is keyed on `outlineKey`.
  const base = fromDir ? outlineKey(fromDir) : ''
  const parts = (base ? `${base}/${decoded}` : decoded).split('/')
  const out: string[] = []
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { out.pop(); continue }
    out.push(seg)
  }
  return out.join('/')
}

/**
 * Return the relative path of a host-glued internal link (quirk 3), or null. Matches a host followed
 * directly by `./` or `../`, which no well-formed URL has.
 */
export function splitBrokenAbsolute(target: string): string | null {
  const m = /^https?:\/\/[^/\s]+(\.{1,2}\/.*)$/i.exec(target)
  return m ? m[1]! : null
}

export interface OutlineLinkMaps {
  /** decoded archive key (see `outlineKey`) → `/p/<newId>` */
  hrefByPath: ReadonlyMap<string, string>
  /** Outline document id (the trailing part of `/doc/<slug>-<id>`) → `/p/<newId>` */
  hrefByDocId: ReadonlyMap<string, string>
}

/**
 * Rewrite Outline's links using maps built once every page id is known. Unresolved relative links
 * are left as written and counted. `/doc/` URLs for documents outside the export are left uncounted.
 */
export function rewriteOutlineLinks(
  markdown: string,
  nodeDir: string,
  maps: OutlineLinkMaps,
): { markdown: string; deadLinks: number } {
  // Links are relative to the file's directory, one level above the node key.
  const fromDir = dirOf(nodeDir)
  let deadLinks = 0
  const out = markdown.replace(MD_LINK, (whole, bang: string, label: string, target: string) => {
    if (bang) return whole // an embed, handled by the attachment passes
    if (/^(mailto:|#|\/p\/|wks-attachment:)/i.test(target)) return whole

    // Handle host-glued links first, or they would be treated as external.
    const unglued = splitBrokenAbsolute(target)
    const path = unglued ?? target

    const docId = OUTLINE_DOC_URL.exec(safeDecodeOnce(path))?.[1]
    if (docId) {
      const byId = maps.hrefByDocId.get(docId)
      return byId ? `[${label}](${byId})` : whole // a document outside the export: not a dead link
    }
    if (!unglued && /^https?:/i.test(target)) return whole

    const href = maps.hrefByPath.get(resolveOutlineRelative(path, fromDir))
    if (!href) { deadLinks++; return whole }
    return `[${label}](${href})`
  })
  return { markdown: out, deadLinks }
}

/**
 * The Outline document id in a `/doc/` link target, or null. The archive stores ids nowhere else,
 * so the id map is built from links found in every body.
 */
export function outlineDocIdOf(target: string): string | null {
  return OUTLINE_DOC_URL.exec(safeDecodeOnce(target))?.[1] ?? null
}

/** Every `(target)` in a Markdown body, for the passes that need to look at links without editing them. */
export function outlineLinkTargets(markdown: string): string[] {
  return [...markdown.matchAll(MD_LINK)].map((m) => m[3] as string)
}
