// Confluence HTML export dialect. Only the HTML export is read. The XML backup and the REST API are
// out of scope (the REST route would need credentials and outbound fetches). The output is Markdown,
// so no raw HTML reaches a page body. The shared HTML walk lives in ./html-to-markdown.ts. This file
// handles Confluence macros, storage markup, emoticons, task lists and page links.
import type { HTMLElement } from 'node-html-parser'
import type { ImportDegradation } from './index.js'
import { htmlToMarkdown, codeLanguage, type HtmlDialect, type HtmlWalk } from './html-to-markdown.js'

/** True when the archive looks like a Confluence HTML export (its own index + page files). */
export function looksLikeConfluenceExport(paths: readonly string[]): boolean {
  const lower = paths.map((p) => p.toLowerCase())
  const hasHtml = lower.some((p) => p.endsWith('.html') || p.endsWith('.htm'))
  return hasHtml && lower.some((p) => /(^|\/)(index|main)\.html?$/.test(p) || /(^|\/)attachments\//.test(p))
}

const BLOCK_MACROS = new Map<string, string>([
  // The Info macro's class is `confluence-information-macro-information`, so `information` must be
  // mapped as well as `info`.
  ['info', 'note'], ['information', 'note'], ['note', 'note'], ['tip', 'tip'],
  ['warning', 'warning'], ['panel', 'note'],
])

interface Ctx {
  walk: HtmlWalk
  title: string
  degraded: ImportDegradation[]
  /** Lower-cased page names in the archive. A link outside this set cannot become a wikilink. */
  pageNames: ReadonlySet<string>
  /** Storage-format labels already reported for this page (see `reportStorage`). */
  storageSeen: Set<string>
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

/**
 * Report a storage-format element once per label per page. A migrated page can repeat the same
 * `ac:link` dozens of times, and identical rows would bury the other findings.
 */
function reportStorage(el: HTMLElement, tag: string, ctx: Ctx): void {
  const detail = storageLabel(el, tag)
  // JSON key instead of a NUL-delimited string: a literal NUL byte would make git treat this file as binary.
  const key = JSON.stringify([ctx.title, detail])
  if (ctx.storageSeen.has(key)) return
  ctx.storageSeen.add(key)
  ctx.degraded.push({ node: ctx.title, code: 'confluenceStorageFormat',
    what: 'Confluence storage-format markup not converted', detail, params: { name: detail } })
}

/**
 * Convert one exported page's HTML body into Markdown. A macro with no Markdown form becomes a
 * labelled block quote naming the macro and is reported. Content is never dropped.
 */
export function confluenceHtmlToMarkdown(html: string, title: string, pageNames: ReadonlySet<string> = new Set()): { markdown: string; degraded: ImportDegradation[] } {
  const storageSeen = new Set<string>()
  // One Ctx per walk, built on first use: the hooks receive the walk, and the walk owns the report.
  let ctx: Ctx | null = null
  const ctxOf = (walk: HtmlWalk): Ctx => (ctx ??= { walk, title: walk.title, degraded: walk.degraded, pageNames, storageSeen })
  const dialect: HtmlDialect = {
    // The export wraps the real content. Fall back to the whole document when the wrapper is absent.
    contentRoot: (root) => root.querySelector('#main-content') ?? root.querySelector('body') ?? root,
    block: (el, tag, walk) => {
      const c = ctxOf(walk)
      // Checked first: a storage element such as `ac:layout` would otherwise be flattened like an
      // unknown container.
      if (isStorageTag(tag)) return renderStorage(el, tag, c)
      if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'span') {
        const macro = macroOf(el)
        if (macro) return renderMacro(el, macro, c)
      }
      return undefined
    },
    inline: (el, tag, walk) => {
      // Inline storage elements (`<ac:link>`) never reach the block hook. Keep the text and report
      // the element, because a block-quote marker would break the sentence.
      if (!isStorageTag(tag)) return undefined
      reportStorage(el, tag, ctxOf(walk))
      return walk.inline(el)
    },
    image: (el, walk) => image(el, ctxOf(walk)),
    link: (href, text, walk) => pageLink(href, text, ctxOf(walk)),
    listMarker: (list, li, _i, _ordered) => {
      // `<ul class="inline-task-list">` with `checked` items maps to a GFM task list.
      if (!/(^|\s)inline-task-list(\s|$)/.test(list.getAttribute('class') ?? '')) return undefined
      return `- [${/(^|\s)checked(\s|$)/.test(li.getAttribute('class') ?? '') ? 'x' : ' '}]`
    },
  }
  return htmlToMarkdown(html, title, dialect)
}

/**
 * Render a storage-format element as a labelled block quote (the same shape as unsupported macros)
 * and report it.
 */
function renderStorage(el: HTMLElement, tag: string, ctx: Ctx): string {
  reportStorage(el, tag, ctx)
  const label = storageLabel(el, tag)
  // Children are walked normally so their text is kept. Nested storage elements report themselves.
  const inner = ctx.walk.children(el).join('\n\n').trim()
  return inner ? `> [Confluence storage format: ${label}]\n>\n${inner.split('\n').map((l) => `> ${l}`).join('\n')}`
    : `> [Confluence storage format: ${label}]`
}

/** Confluence marks its macros on the wrapper. Both export vintages are handled. */
function macroOf(el: HTMLElement): string | null {
  const name = el.getAttribute('data-macro-name')
  if (name) return name.toLowerCase()
  const cls = el.getAttribute('class') ?? ''
  const m = /(?:^|\s)(?:confluence-information-macro-)(\w+)/.exec(cls)
  if (m) return m[1]!.toLowerCase()
  if (/(?:^|\s)code(?:$|\s)/.test(cls) && el.querySelector('pre')) return 'code'
  return null
}

function renderMacro(el: HTMLElement, macro: string, ctx: Ctx): string {
  const directive = BLOCK_MACROS.get(macro)
  if (directive) {
    const inner = ctx.walk.children(el).join('\n\n').trim()
    return `:::${directive}\n${inner}\n:::`
  }
  if (macro === 'code') {
    const pre = el.querySelector('pre')
    if (pre) return `\`\`\`${codeLanguage(el)}\n${pre.text.replace(/\n+$/, '')}\n\`\`\``
  }
  if (macro === 'toc') return ':::toc\n:::'
  // No Markdown form: keep a labelled marker so the user sees what was there, and report it.
  ctx.degraded.push({ node: ctx.title, code: 'confluenceMacroNoEquivalent',
    what: 'Confluence macro has no equivalent', detail: macro, params: { macro } })
  const inner = ctx.walk.children(el).join('\n\n').trim()
  return inner ? `> [Confluence macro: ${macro}]\n>\n${inner.split('\n').map((l) => `> ${l}`).join('\n')}`
    : `> [Confluence macro: ${macro}]`
}

// Confluence emoticons are images hosted by the old instance, and the editor does not render
// `:shortcode:`s, so known names map to Unicode. Only unknown names fall back to `:name:` and are reported.
const EMOTICONS: Record<string, string> = {
  smile: '🙂', sad: '🙁', wink: '😉', laugh: '😄', cheeky: '😜',
  'thumbs-up': '👍', 'thumbs-down': '👎',
  tick: '✅', cross: '❌', warning: '⚠️', information: 'ℹ️', question: '❓',
  'light-on': '💡', 'light-off': '🔅', 'yellow-star': '⭐', 'red-star': '⭐',
  'green-star': '⭐', 'blue-star': '⭐', heart: '❤️', broken: '💔',
  plus: '➕', minus: '➖', check: '✅', flag: '🚩', 'star-yellow': '⭐',
}

function image(el: HTMLElement, ctx?: Ctx): string | undefined {
  const src = el.getAttribute('src') ?? ''
  const alt = el.getAttribute('alt') ?? ''
  if (!src) return ''
  // Emoticon images point into the old installation and would break after import, so they are
  // replaced by their name.
  const byPath = /(^|\/)(images\/icons\/emoticons|emoticons)\//i.test(src)
    || /^https?:\/\/[^/]+\/(?:wiki\/)?images\/icons\//i.test(src)
  // Confluence Cloud serves emoji from a CDN, so they are recognised by class instead of path. Only remote
  // sources: a class-tagged image carried in the archive still imports as an image.
  const byClass = /(^|\s)(emoji|emoticon)(-[\w-]+)?(\s|$)/i.test(el.getAttribute('class') ?? '')
    && /^https?:\/\//i.test(src)
  if (byPath || byClass) {
    // Older exports write `smile`, newer ones `:smile:`, so strip the colons before the lookup.
    const name = alt.trim().replace(/^:+/, '').replace(/:+$/, '')
    const key = name.toLowerCase()
    const glyph = EMOTICONS[key] ?? EMOTICONS[key.replace(/[_ ]/g, '-')]
    if (glyph) return glyph // mapped: nothing lost, so nothing to report
    ctx?.degraded.push({ node: ctx.title, code: 'emojiReplacedByName',
      what: 'emoji image replaced by its name', detail: name || src, params: { name: name || src } })
    return name ? `:${name}:` : ''
  }
  return `![${alt}](${src})`
}

/** An `<a href>`: an export page link becomes a wikilink hand-off and everything else stays a link. */
function pageLink(href: string, text: string, ctx: Ctx): string | undefined {
  // Export links point at `Other page.html`. Rewrite them to `[[Other page|label]]` so the shared
  // wikilink resolver handles them.
  const internal = /^(?!https?:|mailto:|#)([^?#]+)\.html?(?:[?#].*)?$/i.exec(decodeSafe(href))
  if (internal) {
    const base = internal[1]!
    const leaf = base.slice(base.lastIndexOf('/') + 1)
    // Only for pages in the archive. An unresolved wikilink would be left as literal `[[...]]`.
    // Links to pages outside the export become plain text and are reported.
    if (ctx.pageNames.has(leaf.toLowerCase())) return `[[${leaf}|${text}]]`
    ctx.degraded.push({ node: ctx.title, code: 'linkOutsideExport',
      what: 'link to a page outside the export', detail: leaf, params: { target: leaf } })
    return text
  }
  // Attachment links are left as-is here and re-pointed in `rewriteBody`, where attachment ids exist
  // and unresolved ones are reported.
  return undefined
}

function decodeSafe(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}
