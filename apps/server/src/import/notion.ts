// Notion "Markdown & CSV" export dialect. The export is a folder of Markdown walked like a vault, with
// two differences:
//  - Every entry name ends in a 32-hex id. It is stripped from the title and kept as `sourceRef`,
//    because Notion's internal links point at those file names.
//  - A database (`<Db name> <id>.csv` plus a folder of row pages) becomes one page with a GFM table
//    and the rows as children. This is reported per database as a loss.
import { maskCode } from '@wikistead/macro-render'
import type { ImportDegradation } from './index.js'

const HEX_SUFFIX = /[ _-]([0-9a-f]{32})$/i

/** Split a Notion export name into title and id. `sourceRef` is the whole base name. */
export function splitNotionName(base: string): { title: string; hex: string | null } {
  const m = HEX_SUFFIX.exec(base)
  if (!m) return { title: base, hex: null }
  return { title: base.slice(0, m.index).trim(), hex: m[1]!.toLowerCase() }
}

/** A Notion file name as its folder is usually named: newer exports leave the id off the folder. */
export function notionFolderName(leaf: string): { title: string; id: string | null } {
  const { title, hex } = splitNotionName(leaf)
  return { title, id: hex }
}

/** True when a folder of files looks like a Notion export (any entry carrying the 32-hex suffix). */
export function looksLikeNotionExport(paths: readonly string[]): boolean {
  return paths.some((p) => {
    const base = p.replace(/\.(md|csv)$/i, '')
    const leaf = base.slice(base.lastIndexOf('/') + 1)
    return HEX_SUFFIX.test(leaf)
  })
}

// ── <aside> → callout ────────────────────────────────────────────────────────
// Notion has no Markdown for a callout and writes `<aside>` around it, with the icon first: an emoji
// in the text, or an `<img>` for its own icons. Callouts nest, and the fence of an outer one is longer.
const ASIDE_TAG = /<(\/?)aside>/gi
const LEADING_ICON = /^<img\b[^>]*>/i

interface Aside { open: number; bodyFrom: number; bodyTo: number; end: number; children: Aside[] }

export function convertNotionAsides(
  markdown: string,
  node: { title: string },
): { markdown: string; degraded: ImportDegradation[] } {
  const masked = maskCode(markdown)
  const roots: Aside[] = []
  const open: Aside[] = []
  for (const tag of markdown.matchAll(ASIDE_TAG)) {
    if (masked[tag.index] !== '<') continue
    if (!tag[1]) {
      open.push({ open: tag.index, bodyFrom: tag.index + tag[0].length, bodyTo: -1, end: -1, children: [] })
      continue
    }
    const aside = open.pop()
    if (!aside) continue
    aside.bodyTo = tag.index
    aside.end = tag.index + tag[0].length
    ;(open.at(-1)?.children ?? roots).push(aside)
  }
  // A tag left unclosed stays as text, but the pairs inside it still convert.
  for (const rest of open) roots.push(...rest.children)

  let callouts = 0
  const links: string[] = []
  const height = (a: Aside): number => 1 + Math.max(0, ...a.children.map(height))
  // The text of `[from, to)` with every aside in it converted.
  const render = (from: number, to: number, asides: readonly Aside[]): string => {
    let out = ''
    let at = from
    for (const a of asides) {
      const lead = markdown.slice(at, a.open)
      const indent = /(?:^|\n)([ \t]*)$/.exec(lead)?.[1] ?? ''
      const fence = ':'.repeat(2 + height(a))
      let body = render(a.bodyFrom, a.bodyTo, a.children).replace(/^\s*\n|\n\s*$/g, '').replace(/^[ \t]+(?=<img)/, '').trim()
      body = body.replace(LEADING_ICON, (img) => {
        const attr = (name: string) => new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(img)?.[1] ?? ''
        const src = attr('src')
        const alt = attr('alt') || 'icon'
        if (!/^https?:/i.test(src)) return `![${alt}](${src})`
        links.push(src)
        return `[${alt}](${src})`
      })
      callouts++
      const before = out + lead.slice(0, lead.length - indent.length)
      const gap = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
      out = `${before}${gap}${indent}${fence}note\n${indent}${body}\n${indent}${fence}`
      at = a.end
      // Keep what follows out of the fence's line.
      if (at < to && !markdown.startsWith('\n', at)) out += '\n\n'
    }
    return out + markdown.slice(at, to)
  }
  const out = render(0, markdown.length, roots)
  const degraded: ImportDegradation[] = []
  if (callouts) degraded.push({ node: node.title, code: 'asideBecameCallout', what: 'Notion callout became a note callout',
    detail: `${callouts} callout(s)`, params: { count: callouts } })
  for (const url of links) degraded.push({ node: node.title, code: 'calloutIconKeptAsLink',
    what: 'callout icon kept as a link', detail: url, params: { url } })
  return { markdown: out, degraded }
}

// ── CSV → GFM table ──────────────────────────────────────────────────────────
// Small RFC 4180 reader (doubled quotes, newlines inside quoted fields) instead of a dependency.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const src = text.replace(/\r\n?/g, '\n')
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++ } else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"') { quoted = true; continue }
    if (ch === ',') { row.push(field); field = ''; continue }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue }
    field += ch
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

/** Render parsed CSV as a GFM table. Cell pipes are escaped so one value cannot split a row. */
export function csvToMarkdownTable(rows: readonly string[][]): string {
  if (rows.length === 0) return ''
  const esc = (c: string) => c.replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim()
  const header = rows[0]!.map(esc)
  const out = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`]
  for (const r of rows.slice(1)) {
    const cells = header.map((_, i) => esc(r[i] ?? ''))
    out.push(`| ${cells.join(' | ')} |`)
  }
  return out.join('\n')
}

/** Reported for every database, with its row count. */
export function databaseDegradation(name: string, rowCount: number): ImportDegradation {
  return {
    node: name,
    code: 'notionDatabaseFlattened',
    what: 'database became a page with a table',
    detail: `${rowCount} row(s) — Notion views (board, gallery, calendar), filters and sorts have no equivalent here`,
    params: { rows: rowCount },
  }
}

/**
 * Rewrite Notion's internal links using a map keyed by the 32-hex id. Both relative file links
 * (`Roadmap%20abc123….md`) and notion.so URLs carry the id. Unresolved links are left as-is and counted.
 */
// The leading `!` is captured so embeds are skipped: assets live under `Page <32hex>/asset.png`, and
// matching that hex would turn an image into a link to its page. The attachment map handles embeds.
const MD_LINK = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g
// The id counts only in the linked page's own name. A file stored under `Page <hex>/` is not that page.
const PAGE_FILE_HEX = /([0-9a-f]{32})(?:_all)?\.(?:md|csv|html?)$/i
const PAGE_URL_HEX = /^https?:\/\/(?:www\.)?notion\.so\/(?:[^?#]*[-/])?([0-9a-f]{32})\/?(?:[?#]|$)/i

export function rewriteNotionLinks(
  markdown: string,
  hrefByHex: ReadonlyMap<string, string>,
): { markdown: string; deadLinks: number } {
  let deadLinks = 0
  const out = markdown.replace(MD_LINK, (whole, bang: string, label: string, target: string) => {
    if (bang) return whole // embed, handled by the attachment map
    if (/^(https?:\/\/(?!(www\.)?notion\.so)|mailto:|wks-attachment:)/i.test(target)) return whole
    const decoded = safeDecode(target)
    const hex = (PAGE_URL_HEX.exec(decoded) ?? PAGE_FILE_HEX.exec(decoded.split(/[?#]/)[0]!))?.[1]?.toLowerCase()
    if (!hex) return whole
    const href = hrefByHex.get(hex)
    if (!href) { deadLinks++; return whole }
    return `[${label}](${href})`
  })
  return { markdown: out, deadLinks }
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}
