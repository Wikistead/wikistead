// HTML -> Markdown converter shared by the Confluence importer, single HTML files and converted
// DOCX. The dialect-neutral walk lives here, and a dialect adds its own elements via `HtmlDialect`.
// Output is Markdown only: elements with no Markdown form are flattened to their text and reported.
// It walks a parsed tree (node-html-parser), never regex over raw HTML.
// Input must already be sanitized (`sanitizeExportHtml`). This module is not a sanitizer.
import { parse, type HTMLElement, type Node } from 'node-html-parser'
import type { ImportDegradation } from './index.js'

/** What a dialect hook can call back into: the shared walk, and the page's report. */
export interface HtmlWalk {
  readonly title: string
  readonly degraded: ImportDegradation[]
  /** Render an element's block children, one string per block. */
  children(el: HTMLElement): string[]
  /** Render an element's inline content, optionally skipping nested blocks. */
  inline(el: HTMLElement, skip?: readonly HTMLElement[]): string
}

/**
 * A dialect's own elements. Every hook returns `undefined` to say "not mine" and let the shared walk
 * handle the element. Any string (including `''`) is the dialect's answer.
 */
export interface HtmlDialect {
  /** Pick the element that holds the content (an export's wrapper, the body, ...). */
  contentRoot?(root: HTMLElement): HTMLElement
  /** A block-level element the dialect owns, asked before the shared switch. */
  block?(el: HTMLElement, tag: string, walk: HtmlWalk): string | undefined
  /** An inline element the dialect owns, asked before the shared switch. */
  inline?(el: HTMLElement, tag: string, walk: HtmlWalk): string | undefined
  /** An `<img>`. The shared form is `![alt](src)`. */
  image?(el: HTMLElement, walk: HtmlWalk): string | undefined
  /** An `<a href>` with its rendered text. The shared form is `[text](href)`. */
  link?(href: string, text: string, walk: HtmlWalk): string | undefined
  /** The marker for one list item (`- [x]` for a task list, ...). The shared form is `-` or `1.`. */
  listMarker?(list: HTMLElement, li: HTMLElement, index: number, ordered: boolean): string | undefined
  /** Escape text so a literal `<` or `*` in the source stays text and never becomes markup. */
  escapeText?: boolean
}

export interface HtmlToMarkdownResult { markdown: string; degraded: ImportDegradation[] }

/** Convert one HTML document (or fragment) to Markdown under a dialect. */
export function htmlToMarkdown(html: string, title: string, dialect: HtmlDialect = {}): HtmlToMarkdownResult {
  const degraded: ImportDegradation[] = []
  const root = parse(html, { blockTextElements: { script: false, style: false, pre: true, code: true } })
  const body = dialect.contentRoot?.(root) ?? root.querySelector('body') ?? root
  const walker = new Walker(title, degraded, dialect)
  const md = walker.children(body).join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
  return { markdown: md ? `${md}\n` : '', degraded }
}

class Walker implements HtmlWalk {
  constructor(readonly title: string, readonly degraded: ImportDegradation[], private readonly dialect: HtmlDialect) {}

  children(el: HTMLElement): string[] {
    const out: string[] = []
    for (const node of el.childNodes) {
      const block = this.block(node)
      if (block && block.trim()) out.push(block.trim())
    }
    return out
  }

  private block(node: Node): string {
    const el = node as HTMLElement
    const tag = (el.rawTagName ?? '').toLowerCase()
    if (!tag) return this.text(node).trim()
    const own = this.dialect.block?.(el, tag, this)
    if (own !== undefined) return own
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        return `${'#'.repeat(Number(tag[1]))} ${this.inline(el).trim()}`
      case 'p':
        return this.inline(el).trim()
      case 'ul': case 'ol':
        return this.list(el, tag === 'ol')
      case 'pre': {
        const code = el.querySelector('code')
        return `\`\`\`${codeLanguage(el)}\n${(code ?? el).text.replace(/\n+$/, '')}\n\`\`\``
      }
      case 'table':
        return this.table(el)
      case 'blockquote':
        return this.children(el).map((l) => `> ${l}`).join('\n>\n')
      case 'hr':
        return '---'
      case 'br':
        return ''
      case 'div': case 'section': case 'article': case 'span':
        return this.children(el).join('\n\n')
      case 'img':
        return this.image(el)
      case 'script': case 'style':
        return ''
      default:
        return this.children(el).join('\n\n') || this.inline(el).trim()
    }
  }

  private list(el: HTMLElement, ordered: boolean): string {
    const items = el.querySelectorAll('> li')
    return items.map((li, i) => {
      const nested = li.querySelectorAll('> ul, > ol')
      const own = this.inline(li, nested).trim()
      const marker = this.dialect.listMarker?.(el, li, i, ordered) ?? (ordered ? `${i + 1}.` : '-')
      const sub = nested.map((n) => this.list(n, (n.rawTagName ?? '').toLowerCase() === 'ol')
        .split('\n').map((l) => `  ${l}`).join('\n')).join('\n')
      return sub ? `${marker} ${own}\n${sub}` : `${marker} ${own}`
    }).join('\n')
  }

  private table(el: HTMLElement): string {
    const rows = el.querySelectorAll('tr')
    if (!rows.length) return ''
    const cellsOf = (tr: HTMLElement) => tr.querySelectorAll('th, td')
      .map((c) => this.inline(c).replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim())
    const header = cellsOf(rows[0]!)
    const out = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`]
    for (const tr of rows.slice(1)) {
      const cells = cellsOf(tr)
      while (cells.length < header.length) cells.push('')
      out.push(`| ${cells.slice(0, header.length).join(' | ')} |`)
    }
    // GFM pipe tables cannot merge cells. Report it so the shifted row is not unexplained.
    if (el.querySelector('[colspan], [rowspan]')) {
      this.degraded.push({ node: this.title, code: 'mergedCellsFlattened',
        what: 'merged table cells flattened', detail: 'GFM tables have no rowspan/colspan' })
    }
    return out.join('\n')
  }

  private image(el: HTMLElement): string {
    const own = this.dialect.image?.(el, this)
    if (own !== undefined) return own
    const src = el.getAttribute('src') ?? ''
    const alt = el.getAttribute('alt') ?? ''
    return src ? `![${alt}](${src})` : ''
  }

  inline(el: HTMLElement, skip: readonly HTMLElement[] = []): string {
    let out = ''
    for (const node of el.childNodes) {
      if (skip.includes(node as HTMLElement)) continue
      out += this.inlineNode(node)
    }
    return out
  }

  private inlineNode(node: Node): string {
    const el = node as HTMLElement
    const tag = (el.rawTagName ?? '').toLowerCase()
    if (!tag) return this.text(node)
    const own = this.dialect.inline?.(el, tag, this)
    if (own !== undefined) return own
    switch (tag) {
      case 'strong': case 'b': return `**${this.inline(el).trim()}**`
      case 'em': case 'i': return `*${this.inline(el).trim()}*`
      // GFM has strikethrough, and dropping it would change the sentence's meaning.
      case 's': case 'del': case 'strike': return `~~${this.inline(el).trim()}~~`
      case 'code': return `\`${el.text}\``
      case 'a': {
        const href = el.getAttribute('href') ?? ''
        const text = this.inline(el).trim() || href
        if (!href) return text
        const own = this.dialect.link?.(href, text, this)
        if (own !== undefined) return own
        return `[${text}](${href})`
      }
      case 'img': return this.image(el)
      case 'br': return '\n'
      case 'ul': case 'ol': return `\n${this.list(el, tag === 'ol')}\n`
      case 'script': case 'style': return ''
      default: return this.inline(el)
    }
  }

  private text(node: Node): string {
    // `text` on a text node is the decoded content. Collapse the source's pretty-printing whitespace.
    const t = (node.text ?? '').replace(/\s+/g, ' ')
    return this.dialect.escapeText ? escapeMarkdownText(t) : t
  }
}

export function codeLanguage(el: HTMLElement): string {
  // Confluence puts `brush: bash` on the <pre>; most HTML puts `language-x` on the <code>. Read both.
  const cls = [
    el.getAttribute('class') ?? '',
    el.querySelector('pre')?.getAttribute('class') ?? '',
    el.querySelector('code')?.getAttribute('class') ?? '',
  ].join(' ')
  const m = /brush:\s*([a-z0-9+#-]+)|language-([a-z0-9+#-]+)/i.exec(cls)
  return (m?.[1] ?? m?.[2] ?? '').toLowerCase()
}

/**
 * Backslash-escape characters that would turn source text into Markdown or HTML structure, so the
 * decoded text of `<p>&lt;img onerror=x&gt;</p>` is stored as `\<img ...>`, never as a raw tag.
 */
export function escapeMarkdownText(s: string): string {
  return s.replace(/([\\`*_[\]<>|])/g, '\\$1')
}

// Elements with no Markdown form. The walk keeps their text; the generic dialect reports each tag
// once per page.
const NO_MARKDOWN_FORM = new Set([
  'video', 'audio', 'canvas', 'input', 'select', 'textarea', 'button', 'math', 'dialog', 'meter',
  'progress', 'map', 'area', 'picture', 'source', 'track',
])

/** Options for the dialect used by a single HTML file and by a converted DOCX. */
export interface GenericHtmlOptions {
  /** Resolve an `<img>` the file itself carries (a `data:` URL, a DOCX image) to a Markdown image. */
  image?(src: string, alt: string, walk: HtmlWalk): string | undefined
}

/**
 * Dialect for HTML that is not a known product export (a saved web page, mammoth output). Text is
 * escaped, and elements with no Markdown form are reported.
 */
export function genericHtmlDialect(opts: GenericHtmlOptions = {}): HtmlDialect {
  const reported = new Set<string>()
  const report = (tag: string, walk: HtmlWalk) => {
    if (reported.has(tag)) return
    reported.add(tag)
    walk.degraded.push({ node: walk.title, code: 'htmlElementFlattened',
      what: 'HTML element with no Markdown form, kept as its text', detail: tag, params: { tag } })
  }
  const flatten = (el: HTMLElement, tag: string, walk: HtmlWalk, asBlock: boolean): string | undefined => {
    if (!NO_MARKDOWN_FORM.has(tag)) return undefined
    report(tag, walk)
    return asBlock ? walk.children(el).join('\n\n') || walk.inline(el).trim() : walk.inline(el)
  }
  return {
    escapeText: true,
    block: (el, tag, walk) => flatten(el, tag, walk, true),
    inline: (el, tag, walk) => flatten(el, tag, walk, false),
    image: (el, walk) => {
      const src = el.getAttribute('src') ?? ''
      const alt = escapeMarkdownText(el.getAttribute('alt') ?? '')
      if (!src) return ''
      return opts.image?.(src, alt, walk) ?? `![${alt}](${src})`
    },
    link: (href, text) => `[${text}](${href.replace(/[()\s]/g, encodeURIComponent)})`,
  }
}
