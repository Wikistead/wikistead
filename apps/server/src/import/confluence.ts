// Confluence HTML export dialect. Only the HTML export is read. The XML backup and the REST API are
// out of scope (the REST route would need credentials and outbound fetches). The output is Markdown,
// so no raw HTML reaches a page body. The shared HTML walk lives in ./html-to-markdown.ts. This file
// handles Confluence macros, storage markup, emoticons, task lists and page links, and reads what the
// export says about the pages themselves: their titles, their tree and the names of their files.
import type { HTMLElement } from 'node-html-parser'
import { strFromU8, strToU8 } from 'fflate'
import type { ImportDegradation } from './index.js'
import { htmlToMarkdown, parseHtml, codeLanguage, imageAlt, type HtmlDialect, type HtmlWalk } from './html-to-markdown.js'
import { escapeText, linkTarget } from './html-inline.js'

/** True when the archive looks like a Confluence HTML export (its own index + page files). */
export function looksLikeConfluenceExport(paths: readonly string[]): boolean {
  const lower = paths.map((p) => p.toLowerCase())
  const hasHtml = lower.some((p) => p.endsWith('.html') || p.endsWith('.htm'))
  return hasHtml && lower.some((p) => /(^|\/)(index|main)\.html?$/.test(p) || /(^|\/)attachments\//.test(p))
}

// Macros that are a callout here.
const BLOCK_MACROS = new Map<string, string>([
  // The Info macro's class is `confluence-information-macro-information`, so `information` must be
  // mapped as well as `info`.
  ['info', 'info'], ['information', 'info'], ['note', 'note'], ['tip', 'tip'],
  ['warning', 'warning'], ['panel', 'note'],
])

/** Finds the page of this archive a link points at, by file name or by page id. */
export type PageRefOf = (target: { file?: string; id?: string }) => string | null

interface Ctx {
  walk: HtmlWalk
  title: string
  degraded: ImportDegradation[]
  refOf: PageRefOf
  /** What was already reported for this page. A page can repeat the same markup dozens of times. */
  seen: Set<string>
}

function reportOnce(ctx: Ctx, d: Omit<ImportDegradation, 'node'>): void {
  // JSON key instead of a NUL-delimited string: a literal NUL byte would make git treat this file as binary.
  const key = JSON.stringify([d.code, d.detail])
  if (ctx.seen.has(key)) return
  ctx.seen.add(key)
  ctx.degraded.push({ node: ctx.title, ...d })
}

// Storage-format markup (`<ac:structured-macro>`, `<ri:attachment>`) shows up inside HTML exports from
// older instances. It is not converted, but it is reported so it is never flattened to bare text
// without notice. Reporting instead of rejecting keeps the rest of the archive importable.
const STORAGE_PREFIXES = ['ac:', 'ri:']
const isStorageTag = (tag: string) => STORAGE_PREFIXES.some((p) => tag.startsWith(p))

/** What to call this element in the report: the macro's own name where it has one, else the tag. */
function storageLabel(el: HTMLElement, tag: string): string {
  if (tag === 'ac:structured-macro') {
    const name = el.getAttribute('ac:name')
    if (name) return name.toLowerCase()
  }
  // For `<ac:image><ri:attachment ri:filename="pic.png"/></ac:image>`, name the file so the user can
  // find it in the archive.
  const file = attachmentFilename(el)
  return file ? `${tag} (${file})` : tag
}

function attachmentFilename(el: HTMLElement): string | null {
  const own = el.getAttribute('ri:filename')
  if (own) return own
  for (const child of el.childNodes) {
    const found = (child as HTMLElement).rawTagName ? attachmentFilename(child as HTMLElement) : null
    if (found) return found
  }
  return null
}

function reportStorage(el: HTMLElement, tag: string, ctx: Ctx): void {
  const detail = storageLabel(el, tag)
  reportOnce(ctx, { code: 'confluenceStorageFormat',
    what: 'Confluence storage-format markup not converted', detail, params: { name: detail } })
}

/** CDATA sections hold the text of storage-format code macros. The HTML parser would drop them. */
const cdataAsText = (html: string): string => html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,
  (_m, text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;'))

/**
 * Convert one exported page's HTML body into Markdown. A macro with no Markdown form becomes a
 * labelled block quote naming the macro and is reported. Content is never dropped.
 */
export function confluenceHtmlToMarkdown(html: string, title: string, refOf: PageRefOf = () => null): { markdown: string; degraded: ImportDegradation[] } {
  // One Ctx per walk, built on first use: the hooks receive the walk, and the walk owns the report.
  let ctx: Ctx | null = null
  const ctxOf = (walk: HtmlWalk): Ctx => (ctx ??= { walk, title: walk.title, degraded: walk.degraded, refOf, seen: new Set() })
  const dialect: HtmlDialect = {
    contentRoot,
    isBlock: (_el, tag) => /^ac:(structured-macro|layout|rich-text-body|task-list)/.test(tag),
    block: (el, tag, walk) => {
      const c = ctxOf(walk)
      if (isStorageTag(tag)) {
        reportStorage(el, tag, c)
        return walk.labelledQuote(`[Confluence storage format: ${storageLabel(el, tag)}]`, el)
      }
      const macro = tag === 'div' || tag === 'section' || tag === 'article' || tag === 'span' ? macroOf(el) : null
      return macro ? renderMacro(el, macro, c) : undefined
    },
    inline: (el, tag, walk) => {
      if (isStorageTag(tag)) {
        // Keep the text and report the element. A block-quote marker would break the sentence.
        reportStorage(el, tag, ctxOf(walk))
        return tag === 'ac:image' ? escapeText(`[Confluence storage format: ${storageLabel(el, tag)}]`) : undefined
      }
      const macro = el.getAttribute('data-macro-name')?.toLowerCase()
      if (macro === 'toc') return renderMacro(el, macro, ctxOf(walk))
      return undefined
    },
    image: (el, walk) => image(el, ctxOf(walk)),
    link: (href, walk) => pageLink(href, ctxOf(walk)),
    task: (list, li) => {
      // `<ul class="inline-task-list">` with `checked` items maps to a GFM task list.
      if (!/(^|\s)inline-task-list(\s|$)/.test(list.getAttribute('class') ?? '')) return undefined
      return /(^|\s)checked(\s|$)/.test(li.getAttribute('class') ?? '')
    },
  }
  return htmlToMarkdown(cdataAsText(html), title, dialect)
}

/**
 * The element holding the page's own content. Without the export's wrapper it is the whole body, less
 * the export's header, footer and lists of files and comments.
 */
function contentRoot(root: HTMLElement): HTMLElement {
  const main = root.querySelector('#main-content')
  if (main) return main
  const body = root.querySelector('body') ?? root
  for (const el of body.querySelectorAll('#main-header, .page-metadata, #footer')) el.remove()
  for (const heading of body.querySelectorAll('#attachments, #comments')) sectionOf(heading).remove()
  return body
}

/** The export puts a page's files and comments in a `pageSection` each, opening with this heading. */
function sectionOf(heading: HTMLElement): HTMLElement {
  return heading.closest('.pageSection') ?? heading
}

/** Confluence marks its macros on the wrapper. Both export vintages are handled. */
function macroOf(el: HTMLElement): string | null {
  const name = el.getAttribute('data-macro-name')
  if (name) return name.toLowerCase()
  const cls = ` ${el.getAttribute('class') ?? ''} `
  const m = /\sconfluence-information-macro-(information|info|note|tip|warning)\s/.exec(cls)
  if (m) return m[1]!.toLowerCase()
  if (/\s(code|preformatted)\s/.test(cls) && el.querySelector('pre')) return 'code'
  if (/\sexpand-container\s/.test(cls)) return 'expand'
  if (/\stoc-macro\s/.test(cls)) return 'toc'
  if (/\spanel\s/.test(cls)) return 'panel'
  return null
}

const hasContent = (el: HTMLElement): boolean => !!el.text.trim() || !!el.querySelector('img')

function renderMacro(el: HTMLElement, macro: string, ctx: Ctx): string {
  const { walk } = ctx
  const directive = BLOCK_MACROS.get(macro)
  if (directive) {
    if (!hasContent(el)) return ''
    const heading = el.querySelector('.panelHeader') ?? el.childNodes.find((n) =>
      (n as HTMLElement).rawTagName && /(^|\s)title(\s|$)/.test((n as HTMLElement).getAttribute('class') ?? '')) as HTMLElement | undefined
    const title = heading && heading.parentNode === el ? walk.plain(heading) : ''
    return walk.callout(directive, title, el, title ? heading : null)
  }
  if (macro === 'code' || macro === 'noformat') {
    const pre = el.querySelector('pre')
    if (pre) {
      const header = el.querySelector('.codeHeader')
      const title = header ? walk.plain(header) : ''
      return [title ? `**${escapeText(title)}**` : '', walk.codeBlock(pre, codeLanguage(pre))].filter(Boolean).join('\n\n')
    }
  }
  if (macro === 'expand') {
    const label = el.querySelector('.expand-control-text')
    const body = el.querySelector('.expand-content')
    if (body) return walk.callout('details', label ? walk.plain(label) : '', body)
    return walk.callout('details', '', el)
  }
  if (macro === 'toc') {
    reportOnce(ctx, { code: 'confluenceTocDropped',
      what: 'table of contents macro not imported: the page shows one made from its headings' })
    return ''
  }
  // No Markdown form: keep a labelled marker so the user sees what was there, and report it.
  reportOnce(ctx, { code: 'confluenceMacroNoEquivalent',
    what: 'Confluence macro has no equivalent', detail: macro, params: { macro } })
  return walk.labelledQuote(`[Confluence macro: ${macro}]`, el)
}

// Confluence emoticons are images hosted by the old instance, and the editor does not render
// `:shortcode:`s, so known names map to Unicode. Only unknown names fall back to `:name:` and are reported.
const EMOTICONS: Record<string, string> = {
  smile: '🙂', sad: '🙁', wink: '😉', laugh: '😄', cheeky: '😜',
  'thumbs-up': '👍', 'thumbs-down': '👎',
  tick: '✅', cross: '❌', warning: '⚠️', information: 'ℹ️', question: '❓',
  'light-on': '💡', 'light-off': '🔅', 'yellow-star': '⭐', 'red-star': '⭐',
  'green-star': '⭐', 'blue-star': '⭐', heart: '❤️', broken: '💔',
  'big-grin': '😄', 'check-mark': '✅', 'cross-mark': '❌', 'light-bulb-on': '💡', 'light-bulb-off': '🔅',
  plus: '➕', minus: '➖', check: '✅', flag: '🚩', 'star-yellow': '⭐',
}

/** The character a Confluence Cloud emoji stands for, from the attributes the export leaves on it. */
function emojiCharacter(el: HTMLElement): string | null {
  const id = el.getAttribute('data-emoji-id') ?? ''
  if (/^[0-9a-f]{2,6}(-[0-9a-f]{2,6})*$/i.test(id)) {
    const points = id.split('-').map((h) => Number.parseInt(h, 16))
    if (points.every((p) => p >= 0x23 && p <= 0x10ffff && !(p >= 0xd800 && p <= 0xdfff))) return String.fromCodePoint(...points)
  }
  const fallback = el.getAttribute('data-emoji-fallback') ?? ''
  return /^[^\x00-\x7f]{1,12}$/.test(fallback) ? fallback : null
}

function image(el: HTMLElement, ctx: Ctx): string {
  const src = el.getAttribute('src') ?? ''
  const alt = imageAlt(el)
  // Emoticon images point into the old installation and would break after import, so they are
  // replaced by their character, or by their name.
  const byPath = /(^|\/)(images\/icons\/emoticons|emoticons)\//i.test(src)
    || /^https?:\/\/[^/]+\/(?:wiki\/)?images\/icons\//i.test(src)
  // Confluence Cloud serves emoji from a CDN, so they are recognised by class instead of path. Only remote
  // sources: a class-tagged image carried in the archive still imports as an image.
  const byClass = /(^|\s)(emoji|emoticon)(-[\w-]+)?(\s|$)/i.test(el.getAttribute('class') ?? '')
    && /^https?:\/\//i.test(src)
  if (byPath || byClass) {
    // A Cloud export calls every emoji `blue-star`, so what the emoji really is comes first.
    const character = emojiCharacter(el)
    if (character) return character
    // Older exports write `smile`, newer ones `:smile:` or `(smile)`, and some name the emoticon apart.
    const names = ['data-emoji-shortname', 'alt', 'data-emoticon-name'].map((a) =>
      (el.getAttribute(a) ?? '').trim().replace(/^[:(]+/, '').replace(/[:)]+$/, '')).filter((n) => n && !/^blue.star$/i.test(n))
    const name = names[0] ?? ''
    const glyph = names.map((n) => EMOTICONS[n.toLowerCase().replace(/[_ ]/g, '-')]).find(Boolean)
      ?? (/blue.star/i.test(alt) ? EMOTICONS['blue-star'] : undefined)
    if (glyph) return glyph // mapped: nothing lost, so nothing to report
    reportOnce(ctx, { code: 'emojiReplacedByName',
      what: 'emoji image replaced by its name', detail: name || src, params: { name: name || src } })
    return name ? escapeText(`:${name}:`) : ''
  }
  // The export's own bullets and page icons. The archive's `images/icons` is decoration, not content.
  if (/^(\.\/)?images\/icons\//i.test(src)) return alt
  if (!src) return alt
  return `![${alt}](${linkTarget(/^attachments\//.test(src) ? src.replace(/[?#].*$/, '') : src)})`
}

/** Where a link goes: a page of this archive, `null` for one it cannot reach, else as written. */
function pageLink(href: string, ctx: Ctx): string | null | undefined {
  const decoded = decodeSafe(href)
  // A link into the old instance still names the page by its id.
  const id = /^(?:https?:\/\/|\/).*(?:\/pages\/(?:edit(?:-v2)?\/)?(\d+)(?:[/?#]|$)|[?&]pageId=(\d+))/i.exec(decoded)
  const byId = id ? ctx.refOf({ id: id[1] ?? id[2]! }) : null
  if (byId) return `/p/${byId}`
  const anchor = /#(.+)$/.exec(decoded)?.[1]
  const dropAnchor = () => {
    if (anchor) reportOnce(ctx, { code: 'headingAnchorDropped', what: 'link to a heading, pointing at the page instead',
      detail: `#${anchor}`, params: { target: '', anchor: `#${anchor}` } })
  }
  // The export names a heading `Page-Heading`, which is not an address here.
  if (href.startsWith('#')) { dropAnchor(); return null }
  const internal = /^(?!https?:|mailto:)([^?#]+)\.html?(?:[?#].*)?$/i.exec(decoded)
  const file = internal?.[1]!.slice(internal[1]!.lastIndexOf('/') + 1)
  const ref = file ? ctx.refOf({ file }) : null
  if (ref) { dropAnchor(); return `/p/${ref}` }
  // A page the export left out, or a path on the old server. Either would be a dead link here.
  if (file || (href.startsWith('/') && !href.startsWith('//'))) {
    const target = file ?? decoded
    reportOnce(ctx, { code: 'linkOutsideExport', what: 'link to a page outside the export', detail: target, params: { target } })
    return null
  }
  // Attachment links are re-pointed in `rewriteBody`, where attachment ids exist and unresolved ones
  // are reported. The query is a download option of the old server.
  return /^attachments\//.test(href) ? href.replace(/[?#].*$/, '') : undefined
}

function decodeSafe(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

// ── The archive ──────────────────────────────────────────────────────────────

export interface ConfluencePage {
  title: string
  /** The `dir` of the page above it, when the export has that page. */
  parent: string | null
  /** The key links to this page were written with. */
  ref: string
  /** Position in the export's own page tree. */
  order: number
  /** This page's files: where they are in the archive, and what the page calls them. */
  files: { path: string; relPath: string; name: string }[]
}

export interface ConfluenceArchive {
  /** The entries with each page as Markdown. */
  files: Record<string, Uint8Array>
  /** By `dir`: the page's path without its extension. */
  pages: Map<string, ConfluencePage>
  degraded: ImportDegradation[]
}

const HTML_FILE = /\.html?$/i
const INDEX_FILE = /(^|\/)(index|main)\.html?$/i
/** What the export needs to look like Confluence in a browser. */
const EXPORT_CHROME = /(^|\/)(styles\/[^/]+\.css|images\/(icons|border)\/.*)$/i
const textOf = (el: HTMLElement | null): string => (el?.text ?? '').replace(/\s+/g, ' ').trim()
const fileOf = (href: string): string => decodeSafe(href).replace(/[?#].*$/, '').split('/').pop()!.replace(HTML_FILE, '').toLowerCase()

/** The title without the space's name in front (`Space : Title`) or the id behind (`Title_123`). */
function titleOf(root: HTMLElement, leaf: string): string {
  const shown = textOf(root.querySelector('#title-text'))
  if (shown) {
    const space = textOf(root.querySelector('#breadcrumbs a'))
    if (space && shown.startsWith(`${space} : `)) return shown.slice(space.length + 3)
    const cut = shown.indexOf(' : ')
    return cut > 0 ? shown.slice(cut + 3) : shown
  }
  return leaf.replace(/_\d+$/, '') || leaf
}

/** The page tree the index lists: each page's position, and the page it sits under. */
function readIndex(html: string): Map<string, { order: number; parent: string | null }> {
  const out = new Map<string, { order: number; parent: string | null }>()
  for (const a of parseHtml(html).querySelectorAll('li a')) {
    const file = fileOf(a.getAttribute('href') ?? '')
    const above = a.closest('li')?.parentNode?.closest('li')?.childNodes.find((n) => (n as HTMLElement).rawTagName?.toLowerCase() === 'a') as HTMLElement | undefined
    if (file && !out.has(file)) out.set(file, { order: out.size, parent: above ? fileOf(above.getAttribute('href') ?? '') : null })
  }
  return out
}

/** Convert every page of an export, and read what it says about them. */
export function convertConfluenceArchive(entries: Record<string, Uint8Array>): ConfluenceArchive {
  const files: Record<string, Uint8Array> = {}
  const degraded: ImportDegradation[] = []
  const sources: { dir: string; leaf: string; html: string }[] = []
  let index = new Map<string, { order: number; parent: string | null }>()
  for (const [path, bytes] of Object.entries(entries)) {
    if (EXPORT_CHROME.test(path)) continue
    if (!HTML_FILE.test(path)) { files[path] = bytes; continue }
    // The index is no page: the tree it lists is the page tree.
    if (INDEX_FILE.test(path)) { index = new Map([...index, ...readIndex(strFromU8(bytes))]); continue }
    const dir = path.replace(HTML_FILE, '')
    sources.push({ dir, leaf: dir.slice(dir.lastIndexOf('/') + 1), html: strFromU8(bytes) })
  }

  // Links and parents name a page by its file, or by the id at the end of the file's name.
  const byFile = new Map<string, string>()
  const byId = new Map<string, string>()
  const refs = new Map<string, string>()
  const idOf = (leaf: string) => /(?:^|_)(\d+)$/.exec(leaf)?.[1]
  sources.forEach(({ dir, leaf }, i) => {
    refs.set(dir, `confluence-${i}`)
    if (!byFile.has(leaf.toLowerCase())) byFile.set(leaf.toLowerCase(), dir)
    const id = idOf(leaf)
    if (id && !byId.has(id)) byId.set(id, dir)
  })
  const refOf: PageRefOf = ({ file, id }) => refs.get((file ? byFile.get(file.toLowerCase()) : byId.get(id!)) ?? '') ?? null

  const filesIn = new Map<string, string[]>()
  for (const path of Object.keys(files)) {
    const folder = path.slice(0, path.lastIndexOf('/') + 1)
    const known = filesIn.get(folder)
    if (known) known.push(path)
    else filesIn.set(folder, [path])
  }

  const pages = new Map<string, ConfluencePage>()
  sources.forEach(({ dir, leaf, html }, i) => {
    const root = parseHtml(html)
    const title = titleOf(root, leaf)
    const listed = index.get(leaf.toLowerCase())
    // The nearest page above that the export has.
    const trail = root.querySelectorAll('#breadcrumbs a').map((a) => byFile.get(fileOf(a.getAttribute('href') ?? '')))
    const parent = trail.reverse().find((d) => d && d !== dir) ?? (listed?.parent ? byFile.get(listed.parent) : undefined) ?? null

    const names = new Map<string, string>()
    const attachments = root.querySelector('#attachments')
    if (attachments) {
      for (const a of sectionOf(attachments).querySelectorAll('a')) {
        const name = textOf(a)
        if (name) names.set(decodeSafe(a.getAttribute('href') ?? ''), name)
      }
    }
    const id = idOf(leaf)
    const base = dir.slice(0, dir.length - leaf.length)
    const own = (id ? filesIn.get(`${base}attachments/${id}/`) ?? [] : []).map((path) => {
      const relPath = path.slice(base.length)
      return { path, relPath, name: names.get(relPath) ?? path.slice(path.lastIndexOf('/') + 1) }
    })
    pages.set(dir, { title, parent, ref: refs.get(dir)!, order: listed?.order ?? index.size + i, files: own })

    const comments = root.querySelector('#comments')
    if (comments) {
      const count = Math.max(1, sectionOf(comments).querySelectorAll('a').filter((a) => a.getAttribute('name')?.startsWith('comment-')).length)
      degraded.push({ node: title, code: 'confluenceCommentsDropped', what: 'page comments not imported',
        detail: `${count} comment(s)`, params: { count } })
    }
    const page = confluenceHtmlToMarkdown(html, title, refOf)
    degraded.push(...page.degraded)
    files[`${dir}.md`] = strToU8(page.markdown)
  })
  return { files, pages, degraded }
}
