// HTML -> Markdown converter shared by the Confluence importer, single HTML files and converted
// DOCX. The dialect-neutral walk lives here, and a dialect adds its own elements via `HtmlDialect`.
//
// One rule carries the whole walk: every container (the page, a list item, a table cell, a quote, a
// callout) is read by `flow`, which returns its blocks in order. Text between blocks becomes a
// paragraph, and marks around blocks move into them. Only the last step differs by container: blocks
// are joined with blank lines, indented under a list marker, or written as the lines of a table cell.
//
// Whatever Markdown cannot hold keeps its text and is named in the report.
// It walks a parsed tree (node-html-parser), never regex over raw HTML.
// Input must already be sanitized (`sanitizeExportHtml`). This module is not a sanitizer.
import { JSDOM } from 'jsdom'
import { parse, type HTMLElement, type Node } from 'node-html-parser'
import { safeHref } from '@wikistead/macro-render'
import type { ImportDegradation } from './index.js'
import { codeSpan, escapeMath, escapeText, linkTarget, withMark, writeInline, type Mark, type Piece } from './html-inline.js'

/** What a dialect hook can call back into: the shared walk, and the page's report. */
export interface HtmlWalk {
  readonly title: string
  readonly degraded: ImportDegradation[]
  /** An element's content as blocks, for the container being written. */
  children(el: HTMLElement): string[]
  /** An element's text on one line, without any markup. */
  plain(el: HTMLElement): string
  /** A `:::type[title]` block, or a quote where one cannot be written. `skip` is the child holding the title. */
  callout(type: string, title: string, el: HTMLElement, skip?: HTMLElement | null): string
  /** A block quote opening with a label. */
  labelledQuote(label: string, el: HTMLElement): string
  codeBlock(el: HTMLElement, language: string): string
}

/**
 * A dialect's own elements. Every hook returns `undefined` to say "not mine" and let the shared walk
 * handle the element. Any string (including `''`) is the dialect's answer.
 */
export interface HtmlDialect {
  /** Pick the element that holds the content (an export's wrapper, the body, ...). */
  contentRoot?(root: HTMLElement): HTMLElement
  /** True for a dialect's own element that stands on its own, like a `<div>`. */
  isBlock?(el: HTMLElement, tag: string): boolean
  /** A block-level element the dialect owns, asked before the shared switch. */
  block?(el: HTMLElement, tag: string, walk: HtmlWalk): string | undefined
  /** An inline element the dialect owns, as Markdown. Asked before the shared switch. */
  inline?(el: HTMLElement, tag: string, walk: HtmlWalk): string | undefined
  /** An `<img>`. The shared form is `![alt](src)`. */
  image?(el: HTMLElement, walk: HtmlWalk): string | undefined
  /** Where an `<a href>` points: a new target, or `null` for text without a link. */
  link?(href: string, walk: HtmlWalk): string | null | undefined
  /** The state of a task-list item. */
  task?(list: HTMLElement, li: HTMLElement): boolean | undefined
}

export interface HtmlToMarkdownResult { markdown: string; degraded: ImportDegradation[] }

const CLOSED_BY_THE_NEXT = 'p|li|dt|dd|tr|td|th|thead|tbody|tfoot|option|colgroup|br|hr|img|input|meta|link|area|base|col|embed|source|track|wbr|param'
const TAG = new RegExp(`<(/?)(?!(?:${CLOSED_BY_THE_NEXT})\\b)[a-z]`, 'gi')

/** True for nesting nobody writes. jsdom takes quadratic time in the depth, so it must not see it. */
function tooDeepForJsdom(html: string): boolean {
  let depth = 0
  for (const m of html.matchAll(TAG)) {
    if (m[1]) depth = Math.max(0, depth - 1)
    else if (++depth > 300) return true
  }
  return false
}

let browserParser: { parseFromString(html: string, type: 'text/html'): { documentElement: { outerHTML: string } } } | undefined

/**
 * Read HTML the way a browser does. Exports have unclosed tags, and a parser that only matches tags
 * puts the rest of the page inside the unclosed element. jsdom runs no script here and loads nothing.
 */
export function parseHtml(html: string): HTMLElement {
  let closed = html
  if (!tooDeepForJsdom(html)) {
    browserParser ??= new (new JSDOM('').window.DOMParser)()
    closed = browserParser.parseFromString(html, 'text/html').documentElement.outerHTML
  }
  return parse(closed, { blockTextElements: { script: false, style: false } })
}

/** Convert one HTML document (or fragment) to Markdown under a dialect. */
export function htmlToMarkdown(html: string, title: string, dialect: HtmlDialect = {}): HtmlToMarkdownResult {
  const root = parseHtml(html)
  const body = dialect.contentRoot?.(root) ?? root.querySelector('body') ?? root
  return new Walker(title, dialect).document(body)
}

const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'center', 'dd', 'details', 'dialog', 'div', 'dl',
  'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
  'hgroup', 'hr', 'legend', 'li', 'main', 'menu', 'nav', 'ol', 'option', 'p', 'pre', 'section', 'summary', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
])
/** Never shown to a reader. */
const SKIPPED = new Set(['script', 'style', 'template', 'head', 'title', 'meta', 'link', 'base', 'colgroup', 'col', 'noscript', 'param'])
const MARKS: Readonly<Record<string, Mark>> = {
  strong: 'strong', b: 'strong', em: 'em', i: 'em', s: 's', del: 's', strike: 's', mark: 'mark',
  code: 'code', kbd: 'code', samp: 'code', tt: 'code',
}
/** Elements with no Markdown form. Their text is kept, and each tag is reported once per page. */
const NO_MARKDOWN_FORM = new Set([
  'video', 'audio', 'canvas', 'input', 'select', 'textarea', 'button', 'math', 'dialog', 'meter',
  'progress', 'map', 'area', 'picture', 'source', 'track', 'u', 'ins', 'sub', 'sup', 'ruby',
])
/** Elements whose content is a picture or another document. Nothing in them is text. */
const EMBEDDED = new Set(['iframe', 'object', 'embed', 'svg', 'applet', 'frame'])

const MAX_DEPTH = 200
const MAX_SPAN = 100
const MAX_PADDED_CELLS = 100_000

const tagOf = (node: Node): string => ((node as HTMLElement).rawTagName ?? '').toLowerCase()
const isText = (node: Node): boolean => node.nodeType === 3
const elementsOf = (el: HTMLElement): HTMLElement[] => el.childNodes.filter((n) => n.nodeType === 1) as HTMLElement[]
const quoteLines = (md: string): string => md.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n')

class Walker implements HtmlWalk {
  readonly degraded: ImportDegradation[] = []
  private readonly seen = new Set<string>()
  private readonly blockInside = new WeakMap<HTMLElement, boolean>()
  /** Checkboxes already written as the state of their list item. */
  private readonly consumed = new Set<Node>()
  /** Inside a table cell, where every block has to become lines. */
  private cell = false
  /** Inside a list item or a quote, where a `:::` block is not read. */
  private nested = 0
  private depth = 0
  private flattenedCells = 0
  private quotedCallouts = 0

  constructor(readonly title: string, private readonly dialect: HtmlDialect) {}

  document(body: HTMLElement): HtmlToMarkdownResult {
    let markdown = this.flow(body.childNodes).join('\n\n')
    // `---` on the first line would open front matter.
    if (markdown.startsWith('---')) markdown = `***${markdown.slice(3)}`
    if (this.flattenedCells) {
      this.degraded.push({ node: this.title, code: 'tableCellFlattened',
        what: 'lists, code or tables inside table cells became plain lines',
        detail: `${this.flattenedCells} cell(s)`, params: { count: this.flattenedCells } })
    }
    if (this.quotedCallouts) {
      this.degraded.push({ node: this.title, code: 'calloutBecameQuote',
        what: 'callout became a quote', detail: `${this.quotedCallouts} callout(s)`, params: { count: this.quotedCallouts } })
    }
    return { markdown: markdown ? `${markdown}\n` : '', degraded: this.degraded }
  }

  // ── Blocks ─────────────────────────────────────────────────────────────────

  children(el: HTMLElement): string[] { return this.flow(el.childNodes) }

  private flow(nodes: readonly Node[], marks: readonly Mark[] = []): string[] {
    const out: string[] = []
    let line: Piece[] = []
    let list: { tag: string; alternate: boolean } | null = null
    const push = (md: string) => { if (md.trim()) { out.push(md); list = null } }
    const flush = () => { if (line.length) push(this.paragraph(line)); line = [] }
    this.depth++
    for (const node of nodes) {
      if (isText(node)) { this.collect(node, marks, line); continue }
      const el = node as HTMLElement
      const tag = tagOf(node)
      if (!tag || SKIPPED.has(tag)) continue
      if (this.depth > MAX_DEPTH) {
        this.reportFlattened(tag)
        flush()
        push(this.paragraph([{ text: rawText(el), marks }]))
        continue
      }
      if (!this.isBlock(el, tag) && !this.hasBlock(el)) { this.collect(node, marks, line); continue }
      flush()
      if (tag === 'ul' || tag === 'ol' || tag === 'menu') {
        // Two lists in a row need different markers, or Markdown joins them and renumbers the second.
        const before = list as { tag: string; alternate: boolean } | null
        const alternate = !this.cell && before?.tag === tag && !before.alternate
        push(this.list(el, tag === 'ol', alternate, marks))
        list = { tag, alternate }
        continue
      }
      for (const md of this.block(el, tag, marks)) push(md)
    }
    flush()
    this.depth--
    return out
  }

  private isBlock(el: HTMLElement, tag: string): boolean {
    return BLOCK.has(tag) || (this.dialect.isBlock?.(el, tag) ?? false)
  }

  private hasBlock(el: HTMLElement): boolean {
    const known = this.blockInside.get(el)
    if (known !== undefined) return known
    // Iterative, so a deeply nested document cannot exhaust the stack.
    let found = false
    const stack: HTMLElement[] = [el]
    while (stack.length && !found) {
      for (const child of elementsOf(stack.pop()!)) {
        const tag = tagOf(child)
        if (SKIPPED.has(tag)) continue
        if (this.isBlock(child, tag)) { found = true; break }
        const inner = this.blockInside.get(child)
        if (inner) { found = true; break }
        if (inner === undefined) stack.push(child)
      }
    }
    this.blockInside.set(el, found)
    return found
  }

  private block(el: HTMLElement, tag: string, marks: readonly Mark[]): string[] {
    const own = this.dialect.block?.(el, tag, this)
    if (own !== undefined) return [own]
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const text = this.paragraph(this.pieces(el, marks)).replace(/\s*\n\s*/g, ' ').replace(/(#+)$/, '\\$1')
        return text ? [this.cell ? text : `${'#'.repeat(Number(tag[1]))} ${text}`] : []
      }
      case 'pre':
        return [this.codeBlock(el, codeLanguage(el)), ...el.querySelectorAll('img').map((img) => this.image(img))]
      case 'code': case 'kbd': case 'samp': case 'tt':
        return [this.codeBlock(el, codeLanguage(el))]
      case 'table':
        return this.table(el, marks)
      case 'blockquote':
        return [this.quote(() => this.flow(el.childNodes, marks))]
      case 'hr':
        return this.cell ? [] : [this.nested ? '***' : '---']
      case 'details': {
        const summary = elementsOf(el).find((c) => tagOf(c) === 'summary')
        const rest = el.childNodes.filter((n) => n !== summary)
        return [this.directive('details', summary ? this.plain(summary) : '', el, () => this.flow(rest, marks))]
      }
      case 'dt':
        return this.flow(el.childNodes, withMark(marks, 'strong'))
      default: {
        if (NO_MARKDOWN_FORM.has(tag)) this.reportFlattened(tag)
        const href = tag === 'a' ? this.hrefOf(el) : null
        const mark = tag === 'a' ? (href ? `link:${href}` as Mark : undefined) : MARKS[tag]
        return this.flow(el.childNodes, mark ? withMark(marks, mark) : marks)
      }
    }
  }

  /** Two line breaks in a row end a paragraph, in HTML written by hand and in Markdown alike. */
  private paragraph(line: readonly Piece[]): string {
    const parts: Piece[][] = [[]]
    let breaks = 0
    for (const p of line) {
      if (p.br) { if (++breaks > 1) continue }
      else if (p.raw ? p.text : p.text.trim()) {
        if (breaks > 1) parts.push([])
        breaks = 0
      }
      parts[parts.length - 1]!.push(p)
    }
    return parts.map((p) => writeInline(p)).filter(Boolean).join('\n\n')
  }

  codeBlock(el: HTMLElement, language: string): string {
    if (el.querySelector('a[href]')) this.reportFlattened('a')
    const code = codeText(el)
    if (!code.trim()) return ''
    if (this.cell) {
      this.cellHadBlock = true
      return code.split('\n').map((l) => (l.trim() ? codeSpan(l.replace(/^\s+/, (ws) => '\u00a0'.repeat(ws.length))) : '')).join('\n')
    }
    const fence = '`'.repeat(Math.max(2, longestRun(code, /`+/g)) + 1)
    return `${fence}${language}\n${code}\n${fence}`
  }

  private quote(content: () => string[]): string {
    if (this.cell) { this.cellHadBlock = true; return content().join('\n') }
    this.nested++
    const inner = content().join('\n\n')
    this.nested--
    return inner ? quoteLines(inner) : ''
  }

  labelledQuote(label: string, el: HTMLElement): string {
    const line = this.cell ? escapeText(label) : label
    return this.quote(() => [line, ...this.children(el)])
  }

  callout(type: string, title: string, el: HTMLElement, skip?: HTMLElement | null): string {
    return this.directive(type, title, el, () => this.flow(el.childNodes.filter((n) => n !== skip)))
  }

  /**
   * A `:::` block. Its lines are read before anything else on the page, so one cannot be written in a
   * list, a quote or a cell, nor around code that has a `:::` line of its own. Those become a quote.
   */
  private directive(name: string, title: string, el: HTMLElement, content: () => string[]): string {
    if (this.cell || this.nested || el.querySelectorAll('pre, code').some((c) => /^:{3}/m.test(codeText(c)))) {
      if (name !== 'details') this.quotedCallouts++
      else this.reportFlattened('details')
      const heading = title || (name === 'details' ? '' : name[0]!.toUpperCase() + name.slice(1))
      return this.quote(() => [...(heading ? [this.paragraph([{ text: heading, marks: ['strong'] }])] : []), ...content()])
    }
    // A label cannot hold brackets, so such a title opens the body instead.
    const label = /[[\]]/.test(title) ? '' : title
    const body = [...(title && !label ? [this.paragraph([{ text: title, marks: ['strong'] }])] : []), ...content()].join('\n\n')
    // The outer fence is longer than any inner one, so an inner close cannot end it.
    const fence = ':'.repeat(Math.max(2, longestRun(body, /^:{3,}/gm)) + 1)
    return `${fence}${name}${label ? `[${label}]` : ''}\n${body ? `${body}\n` : ''}${fence}`
  }

  private list(el: HTMLElement, ordered: boolean, alternate: boolean, marks: readonly Mark[]): string {
    // Exporters also nest a list, or loose text, directly in a list. It belongs to the item above.
    const items: { li: HTMLElement | null; parts: Node[][] }[] = []
    let stray = false
    for (const node of el.childNodes) {
      if (tagOf(node) === 'li') { items.push({ li: node as HTMLElement, parts: [node.childNodes] }); stray = false; continue }
      if (isText(node) ? !node.text.trim() : !tagOf(node) || SKIPPED.has(tagOf(node))) continue
      if (!items.length) items.push({ li: null, parts: [] })
      const { parts } = items[items.length - 1]!
      if (stray) parts[parts.length - 1]!.push(node)
      else parts.push([node])
      stray = true
    }
    let number = Number.parseInt(el.getAttribute('start') ?? items[0]?.li?.getAttribute('value') ?? '1', 10)
    if (!(number >= 0 && number < 1e8)) number = 1
    if (this.cell) this.cellHadBlock = true
    const out: string[] = []
    let loose = false
    for (const { li, parts } of items) {
      const checked = li ? this.taskState(el, li) : undefined
      const bullet = ordered ? `${number++}${alternate ? ')' : '.'}` : alternate ? '*' : '-'
      const pad = this.cell ? '\u00a0\u00a0' : ' '.repeat(bullet.length + 1)
      if (!this.cell) this.nested++
      const blocks = parts.flatMap((nodes) => this.flow(nodes, marks))
      if (!this.cell) this.nested--
      const box = checked === undefined ? '' : this.cell ? (checked ? '☑ ' : '☐ ') : checked ? '[x] ' : '[ ] '
      let text = ''
      blocks.forEach((block, i) => {
        // A nested list may follow its line directly, unless Markdown would read it as more text.
        const tight = i === 1 && !/\n/.test(blocks[0]!) && /^([-*]|1[.)]) \S/.test(block)
        text += i === 0 ? block : this.cell || tight ? `\n${block}` : `\n\n${block}`
        if (i > 0 && !tight) loose = true
      })
      const lines = `${box}${text}`.split('\n')
      out.push(`${bullet} ${lines.map((l, i) => (i && l ? pad + l : l)).join('\n')}`.trimEnd())
    }
    return out.join(loose && !this.cell ? '\n\n' : '\n')
  }

  private taskState(list: HTMLElement, li: HTMLElement): boolean | undefined {
    const own = this.dialect.task?.(list, li)
    if (own !== undefined) return own
    const lead = (el: HTMLElement): HTMLElement | null => {
      const node = el.childNodes.find((n) => (isText(n) ? n.text.trim() : tagOf(n)))
      if (!node || isText(node)) return null
      const tag = tagOf(node)
      return tag === 'input' ? node as HTMLElement : tag === 'p' || tag === 'label' ? lead(node as HTMLElement) : null
    }
    const box = lead(li)
    if (box?.getAttribute('type')?.toLowerCase() !== 'checkbox') return undefined
    this.consumed.add(box)
    return box.hasAttribute('checked')
  }

  // ── Tables ─────────────────────────────────────────────────────────────────

  private cellHadBlock = false

  private table(el: HTMLElement, marks: readonly Mark[]): string[] {
    const rows: HTMLElement[] = []
    const around: Node[][] = []
    const gather = (nodes: readonly Node[]) => {
      let loose: HTMLElement | null = null
      for (const node of nodes) {
        const tag = tagOf(node)
        if (tag === 'tr') { rows.push(node as HTMLElement); loose = null }
        else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') gather(node.childNodes)
        else if (tag === 'td' || tag === 'th') {
          if (!loose) { loose = parse('<tr></tr>').firstChild as HTMLElement; rows.push(loose) }
          loose.childNodes.push(node)
        } else if (!SKIPPED.has(tag)) around.push([node])
      }
    }
    gather(el.childNodes)

    const grid: (string | undefined)[][] = rows.map(() => [])
    let merged = false
    let filler = 0
    rows.forEach((row, r) => {
      let c = 0
      const strays: Node[] = []
      for (const node of row.childNodes) {
        const tag = tagOf(node)
        if (tag !== 'td' && tag !== 'th') { if (!SKIPPED.has(tag)) strays.push(node); continue }
        const cell = node as HTMLElement
        while (grid[r]![c] !== undefined) c++
        let across = span(cell, 'colspan')
        let down = Math.min(span(cell, 'rowspan'), rows.length - r)
        if (across > 1 || down > 1) merged = true
        // A crafted table cannot grow without limit through its spans.
        filler += across * down - 1
        if (filler > MAX_PADDED_CELLS) across = down = 1
        for (let dr = 0; dr < down; dr++) for (let dc = 0; dc < across; dc++) grid[r + dr]![c + dc] ??= ''
        grid[r]![c] = this.cellLine(cell, marks)
        c += across
      }
      if (strays.length) around.push(strays)
    })

    const before = around.flatMap((nodes) => this.flow(nodes, marks))
    const width = grid.reduce((n, row) => Math.max(n, row.length), 0)
    if (!width) return before
    if (merged && !this.seen.has('merged cells')) {
      this.seen.add('merged cells')
      this.degraded.push({ node: this.title, code: 'mergedCellsFlattened',
        what: 'merged table cells flattened', detail: 'GFM tables have no rowspan/colspan' })
    }
    if (this.cell) {
      this.cellHadBlock = true
      return [...before, grid.map((row) => row.filter(Boolean).join(' / ')).filter(Boolean).join('\n')]
    }
    const padRows = width * grid.length <= MAX_PADDED_CELLS
    const line = (row: readonly (string | undefined)[], pad: boolean) =>
      `| ${Array.from({ length: pad ? width : row.length }, (_, i) => row[i] ?? '').join(' | ')} |`
    return [...before, [
      line(grid[0]!, true), `|${'---|'.repeat(width)}`, ...grid.slice(1).map((row) => line(row, padRows)),
    ].join('\n')]
  }

  /** A cell's content on one line, with `<br>` between its lines. */
  private cellLine(cell: HTMLElement, marks: readonly Mark[]): string {
    const outer = this.cell
    const outerBlock = this.cellHadBlock
    this.cell = true
    this.cellHadBlock = false
    const text = this.flow(cell.childNodes, marks).join('\n')
    if (this.cellHadBlock && !outer) this.flattenedCells++
    this.cell = outer
    this.cellHadBlock = outerBlock || this.cellHadBlock
    // Escaped and joined once, by the outermost cell.
    return outer ? text.replace(/\n+/g, ' / ') : escapeMath(text.replace(/\|/g, '\\|').replace(/\n+/g, '<br>'))
  }

  // ── Inline ─────────────────────────────────────────────────────────────────

  plain(el: HTMLElement): string {
    return this.pieces(el, []).map((p) => (p.br ? ' ' : p.raw && p.text.startsWith('![') ? '' : p.text)).join('').replace(/\s+/g, ' ').trim()
  }

  private pieces(el: HTMLElement, marks: readonly Mark[]): Piece[] {
    const out: Piece[] = []
    this.collectChildren(el, marks, out)
    return out
  }

  private collectChildren(el: HTMLElement, marks: readonly Mark[], out: Piece[]): void {
    this.depth++
    for (const node of el.childNodes) this.collect(node, marks, out)
    this.depth--
  }

  /** Append one node's inline content. A block met here (inside a heading) is set off by spaces. */
  private collect(node: Node, marks: readonly Mark[], out: Piece[]): void {
    if (isText(node)) { if (node.text) out.push({ text: node.text, marks }); return }
    const el = node as HTMLElement
    const tag = tagOf(node)
    if (!tag || SKIPPED.has(tag) || this.consumed.has(node)) return
    if (this.depth > MAX_DEPTH) { this.reportFlattened(tag); out.push({ text: rawText(el), marks }); return }
    const own = this.dialect.inline?.(el, tag, this)
    if (own !== undefined) { out.push({ text: own, raw: true, marks }); return }
    if (tag === 'img') { out.push({ text: this.image(el), raw: true, marks }); return }
    if (tag === 'br') { out.push({ text: '', br: true, marks }); return }
    if (tag === 'wbr') return
    if (EMBEDDED.has(tag)) { this.embedded(el, tag, marks, out); return }
    if (NO_MARKDOWN_FORM.has(tag)) this.unsupported(el, tag, marks, out)
    let inner = marks
    if (tag === 'a') {
      const href = this.hrefOf(el)
      if (href) {
        inner = withMark(marks, `link:${href}`)
        if (!el.childNodes.some((n) => (isText(n) ? n.text.trim() : tagOf(n)))) { out.push({ text: href, marks: inner }); return }
      }
    } else if (MARKS[tag]) inner = withMark(marks, MARKS[tag])
    const apart = this.isBlock(el, tag)
    if (apart) out.push({ text: ' ', marks })
    this.collectChildren(el, inner, out)
    if (apart) out.push({ text: ' ', marks })
  }

  private hrefOf(el: HTMLElement): string | null {
    const href = (el.getAttribute('href') ?? '').trim()
    if (!href || !safeHref(href)) return null
    const own = this.dialect.link?.(href, this)
    return own === undefined ? href : own
  }

  private image(el: HTMLElement): string {
    const own = this.dialect.image?.(el, this)
    if (own !== undefined) return own
    const src = el.getAttribute('src') ?? ''
    const alt = imageAlt(el)
    return src ? `![${alt}](${linkTarget(src)})` : alt
  }

  /** A form control or a media element: its value or address is not in its text. */
  private unsupported(el: HTMLElement, tag: string, marks: readonly Mark[], out: Piece[]): void {
    if (tag === 'input' && el.getAttribute('type')?.toLowerCase() === 'hidden') return
    this.reportFlattened(tag)
    const value = tag === 'input' ? el.getAttribute('value') : null
    if (value) out.push({ text: ` ${value} `, marks })
    const src = tag === 'video' || tag === 'audio' || (tag === 'source' && el.getAttribute('src')) ? el.getAttribute('src') : null
    if (src && safeHref(src)) out.push({ text: ' ', marks }, { text: src, marks: withMark(marks, `link:${src}`) }, { text: ' ', marks })
  }

  private embedded(el: HTMLElement, tag: string, marks: readonly Mark[], out: Piece[]): void {
    const src = el.getAttribute('src') ?? el.getAttribute('data') ?? ''
    this.reportEmbedded(tag, src)
    if (src && safeHref(src)) out.push({ text: ' ', marks }, { text: src, marks: withMark(marks, `link:${src}`) }, { text: ' ', marks })
  }

  // ── Report ─────────────────────────────────────────────────────────────────

  private reportFlattened(tag: string): void {
    if (this.seen.has(tag)) return
    this.seen.add(tag)
    this.degraded.push({ node: this.title, code: 'htmlElementFlattened',
      what: 'HTML element with no Markdown form, kept as its text', detail: tag, params: { tag } })
  }

  private reportEmbedded(tag: string, src: string): void {
    const key = JSON.stringify([tag, src])
    if (this.seen.has(key)) return
    this.seen.add(key)
    this.degraded.push(embeddedDegradation(this.title, tag, src))
  }
}

/** Reported for embedded content (a frame, a drawing) a page cannot carry. */
export function embeddedDegradation(node: string, tag: string, src: string): ImportDegradation {
  const what = src ? `${tag}: ${src}` : tag
  return { node, code: 'embeddedContentDropped', what: 'embedded content not imported', detail: what, params: { name: what } }
}

/** The tags `embeddedDegradation` is about. */
export const EMBEDDED_TAGS: readonly string[] = [...EMBEDDED]

function span(cell: HTMLElement, attr: 'colspan' | 'rowspan'): number {
  const n = Number.parseInt(cell.getAttribute(attr) ?? '1', 10)
  return n > 1 ? Math.min(n, MAX_SPAN) : 1
}

const longestRun = (s: string, re: RegExp): number => {
  let n = 0
  for (const m of s.matchAll(re)) n = Math.max(n, m[0].length)
  return n
}

export const imageAlt = (el: HTMLElement): string => (el.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim().replace(/[\\[\]]/g, '\\$&')

/** All text under an element, without recursion. */
function rawText(el: HTMLElement): string {
  let out = ''
  const stack: Node[] = [el]
  while (stack.length) {
    const node = stack.pop()!
    if (isText(node)) { out += `${node.text} `; continue }
    if (SKIPPED.has(tagOf(node))) continue
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!)
  }
  return out
}

/** Code as shown: `<br>` and nested blocks are line breaks, every other tag is only styling. */
function codeText(el: HTMLElement): string {
  let out = ''
  const line = () => { if (out && !out.endsWith('\n')) out += '\n' }
  const walk = (node: Node, depth: number): void => {
    if (isText(node)) { out += node.text; return }
    const tag = tagOf(node)
    if (SKIPPED.has(tag)) return
    if (tag === 'br') { out += '\n'; return }
    if (depth > MAX_DEPTH) { out += rawText(node as HTMLElement); return }
    const apart = depth > 0 && BLOCK.has(tag) && tag !== 'pre'
    if (apart && tag !== 'td') line()
    for (const child of node.childNodes) walk(child, depth + 1)
    if (apart && tag !== 'td') line()
  }
  walk(el, 0)
  return out.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/^\n+|\s+$/g, '')
}

export function codeLanguage(el: HTMLElement): string {
  // Confluence names the brush on the <pre>, in its class or a data attribute; most HTML puts
  // `language-x` on the <code>.
  const from = [el, ...el.querySelectorAll('pre, code')].map((e) =>
    `${e.getAttribute('class') ?? ''} ${e.getAttribute('data-syntaxhighlighter-params') ?? ''}`).join(' ')
  const m = /brush:\s*([a-z0-9+#-]+)|language-([a-z0-9+#-]+)/i.exec(from)
  return (m?.[1] ?? m?.[2] ?? '').toLowerCase()
}

/** Options for the dialect used by a single HTML file and by a converted DOCX. */
export interface GenericHtmlOptions {
  /** Resolve an `<img>` the file itself carries (a `data:` URL, a DOCX image) to a Markdown image. */
  image?(src: string, alt: string, walk: HtmlWalk): string | undefined
}

/** Dialect for HTML that is not a known product export (a saved web page, mammoth output). */
export function genericHtmlDialect(opts: GenericHtmlOptions = {}): HtmlDialect {
  return {
    image: (el, walk) => {
      const src = el.getAttribute('src') ?? ''
      return src ? opts.image?.(src, imageAlt(el), walk) : undefined
    },
  }
}
