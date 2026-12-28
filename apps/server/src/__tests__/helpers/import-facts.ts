// What a reader finds in an HTML document and in the Markdown it was imported as: the words in order,
// the links, the code blocks and the bold text. The HTML side is read by jsdom, the Markdown side by
// the product's own parser, so neither shares code with the converter under test.
import { JSDOM } from 'jsdom'
import { walkMarkdown, type MdSink } from '@wikistead/macro-render'

export interface Facts { words: string[]; links: string[]; code: string[]; bold: string }

const HIDDEN = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'HEAD', 'NOSCRIPT', 'SVG', 'svg', 'IFRAME', 'OBJECT'])
const INLINE = new Set(['A', 'ABBR', 'B', 'BDI', 'CITE', 'CODE', 'DEL', 'EM', 'FONT', 'I', 'INS', 'KBD', 'LABEL', 'MARK', 'Q', 'S',
  'SAMP', 'SMALL', 'SPAN', 'STRIKE', 'STRONG', 'SUB', 'SUP', 'TIME', 'TT', 'U', 'VAR', 'WBR'])
const wordsOf = (s: string): string[] => s.split(/\s+/).filter(Boolean)
const codeOf = (s: string): string => s.replace(/\u00a0/g, ' ').replace(/^\n+|\s+$/g, '')

const parser = new (new JSDOM('').window.DOMParser)()

export function htmlFacts(html: string, select?: (doc: Document) => Element | null): Facts {
  const doc = parser.parseFromString(html, 'text/html')
  const root = select?.(doc) ?? doc.body
  let text = ''
  let bold = ''
  const links: string[] = []
  const code: string[] = []
  const read = (node: ChildNode, isBold: boolean): void => {
    if (node.nodeType === 3) {
      text += node.nodeValue ?? ''
      if (isBold) bold += node.nodeValue ?? ''
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    if (HIDDEN.has(el.tagName)) return
    if (el.tagName === 'BR') { text += ' '; return }
    if (el.tagName === 'A' && el.getAttribute('href') && el.textContent!.trim()) links.push(el.getAttribute('href')!)
    if (el.tagName === 'PRE' && el.textContent!.trim() && !el.closest('td, th')) code.push(codeOf(el.textContent!))
    const block = !INLINE.has(el.tagName)
    if (block) text += ' '
    const strong = isBold || (/^(B|STRONG)$/.test(el.tagName) && !el.closest('h1, h2, h3, h4, h5, h6, pre'))
    el.childNodes.forEach((c) => read(c, strong))
    if (block) text += ' '
  }
  root.childNodes.forEach((c) => read(c, false))
  return { words: wordsOf(text), links, code, bold: bold.replace(/\s+/g, '') }
}

export function markdownFacts(md: string): Facts {
  let text = ''
  let bold = ''
  let depth = 0
  let heading = 0
  const links: string[] = []
  const code: string[] = []
  // A backslash before punctuation is notation, and so is the `<br>` between the lines of a cell.
  const shown = (s: string) => s.replace(/<br>/g, ' ').replace(/\\([!-/:-@[-`{-~])/g, '$1')
  const add = (s: string) => { text += s; if (depth && !heading) bold += s }
  const read = (src: string): void => {
    const sink: MdSink = {
      open(role, d) {
        if (/^h\d$/.test(role)) heading++
        if (role === 'strong') depth++
        else if (role === 'link') links.push(d?.href ?? '')
        else if (role !== 'em' && role !== 's' && role !== 'mark') text += ' '
      },
      close(role) {
        if (/^h\d$/.test(role)) heading--
        if (role === 'strong') depth--
        else if (role !== 'link' && role !== 'em' && role !== 's' && role !== 'mark') text += ' '
      },
      text(s) { add(shown(s)) },
      leaf(role, d) {
        if (role === 'inlineCode') add((d?.text ?? '').replace(/^ (.*[^ ].*) $/, '$1').replace(/\\\|/g, '|'))
        else if (role === 'taskMarker') return
        else if (role === 'br' || role === 'hr') text += ' '
        else add(` {${role}:${d?.text ?? d?.tex ?? ''}} `)
      },
      blockGap() { text += ' ' },
      fence(f) { code.push(codeOf(f.body)); text += ` ${f.body} ` },
      directive(d) { text += ` ${d.label ?? ''} `; read(d.body) },
    }
    walkMarkdown(src, sink, { topLevel: false })
  }
  read(md)
  return { words: wordsOf(text), links, code, bold: bold.replace(/\s+/g, '') }
}

/** The first place two word lists part, with what surrounds it. */
export function firstDifference(want: readonly string[], got: readonly string[]): string | null {
  const n = Math.max(want.length, got.length)
  for (let i = 0; i < n; i++) {
    if (want[i] !== got[i]) return `word ${i}: want "${want.slice(Math.max(0, i - 3), i + 4).join(' ')}" got "${got.slice(Math.max(0, i - 3), i + 4).join(' ')}"`
  }
  return null
}
