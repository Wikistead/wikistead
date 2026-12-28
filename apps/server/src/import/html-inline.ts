// Inline half of the HTML -> Markdown converter: a flat list of pieces, each with the marks around
// it, written out as one paragraph. Working on the flat list is what lets `<b>a </b>b`, a link inside
// bold and two neighbouring bold runs all come out as Markdown that reads back as the same text.
import { cjkFriendlyFlanking, classifyCodePoint, findMathSpans, walkInlineMarkdown, type MdSink } from '@wikistead/macro-render'

export type Mark = 'strong' | 'em' | 's' | 'mark' | 'code' | `link:${string}`

export interface Piece {
  /** Literal text, or ready-made Markdown when `raw` is set (an image). */
  text: string
  raw?: boolean
  /** A line break. */
  br?: boolean
  /** Outermost first. `code` is always last. */
  marks: readonly Mark[]
}

const DELIMITER: Record<string, string> = { strong: '**', em: '*', s: '~~', mark: '==' }

/** Add a mark inside the ones already open. A mark already present, or a link in a link, adds nothing. */
export function withMark(marks: readonly Mark[], mark: Mark): readonly Mark[] {
  if (marks.includes(mark) || (mark.startsWith('link:') && marks.some((m) => m.startsWith('link:')))) return marks
  return marks[marks.length - 1] === 'code' ? [...marks.slice(0, -1), mark, 'code'] : [...marks, mark]
}

const commonPrefix = (a: readonly Mark[], b: readonly Mark[]): readonly Mark[] => {
  let n = 0
  while (n < a.length && n < b.length && a[n] === b[n]) n++
  return a.slice(0, n)
}

/** Collapse whitespace as a browser does, and hoist it out of marks (`**a **` is not bold). */
function normalize(pieces: readonly Piece[]): Piece[] {
  const parts: (Piece & { ws?: boolean })[] = []
  for (const p of pieces) {
    if (p.br) { parts.push(p); continue }
    // Bold around a picture is only a pair of stray asterisks.
    if (p.raw) { if (p.text) parts.push({ ...p, marks: p.text.startsWith('![') ? p.marks.filter((m) => m.startsWith('link:')) : p.marks }); continue }
    for (const t of p.text.split(/(\s+)/)) {
      if (t) parts.push(/^\s/.test(t) ? { text: ' ', ws: true, marks: p.marks } : { text: t, marks: p.marks })
    }
  }
  const out: (Piece & { ws?: boolean })[] = []
  for (const p of parts) {
    const last = out[out.length - 1]
    if (p.ws && (!last || last.ws || last.br)) continue
    if (p.br && last?.ws) out.pop()
    out.push(p)
  }
  while (out.length && (out[out.length - 1]!.ws || out[out.length - 1]!.br)) out.pop()
  while (out.length && out[0]!.br) out.shift()
  return out.map((p, i) => (p.ws ? { ...p, marks: commonPrefix(out[i - 1]!.marks, out[i + 1]!.marks) }
    : p.br ? { ...p, marks: [] } : p))
}

const first = (s: string): number | undefined => s.codePointAt(0)
const last = (s: string): number | undefined => [...s.slice(-2)].pop()?.codePointAt(0)

/** Move punctuation out of a mark where Markdown would not read the delimiter: `**Note:**text`. */
function hoistPunctuation(pieces: readonly Piece[]): Piece[] {
  const styled = (p: Piece) => !p.br && !p.raw && !p.marks.includes('code') && p.marks.some((m) => m in DELIMITER)
  const closed: Piece[] = []
  pieces.forEach((p, i) => {
    const next = pieces[i + 1]
    const shared = next ? commonPrefix(p.marks, next.marks) : []
    const m = styled(p) && next && !next.br && shared.length < p.marks.length
      && !cjkFriendlyFlanking(classifyCodePoint(last(p.text)), classifyCodePoint(first(next.text)), false).canClose
      ? /^(.*?)([\p{P}\p{S}]+)$/su.exec(p.text) : null
    if (!m) { closed.push(p); return }
    if (m[1]) closed.push({ ...p, text: m[1] })
    closed.push({ text: m[2]!, marks: shared })
  })
  const out: Piece[] = []
  for (const p of closed) {
    const prev = out[out.length - 1]
    const shared = prev ? commonPrefix(p.marks, prev.marks) : []
    const m = styled(p) && prev && !prev.br && shared.length < p.marks.length
      && !cjkFriendlyFlanking(classifyCodePoint(last(prev.text)), classifyCodePoint(first(p.text)), false).canOpen
      ? /^([\p{P}\p{S}]+)(.*)$/su.exec(p.text) : null
    if (!m) { out.push(p); continue }
    out.push({ text: m[1]!, marks: shared })
    if (m[2]) out.push({ ...p, text: m[2] })
  }
  return out
}

const BARE_URL = /https?:\/\/[^\s<>[\]"]+/gi

/**
 * Backslash-escape only what would be read as Markdown or HTML. The page shows a backslash as it is
 * written, so escaping every special character would litter ordinary text.
 */
export function escapeText(text: string, before = ' ', after = ' ', inLink = false): string {
  let out = ''
  let at = 0
  const esc = (part: string, from: number): string => part.replace(/[\\`*_[\]<>&~=|]/g, (ch, offset: number) => {
    const i = from + offset
    const prev = text[i - 1] ?? before
    const next = text[i + 1] ?? after
    switch (ch) {
      case '\\': return /[!-/:-@[-`{-~]/.test(next) ? '\\\\' : ch
      case '*': return /\s/.test(prev) && /\s/.test(next) ? ch : '\\*'
      case '_': return /[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next) ? ch : '\\_'
      case ']': return inLink ? '\\]' : ch
      case '<': return /[A-Za-z/!?]/.test(next) ? '\\<' : ch
      case '>': case '|': return ch
      case '&': return /^&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(text.slice(i)) ? '\\&' : ch
      case '~': case '=': return next === ch ? `\\${ch}` : ch
      default: return `\\${ch}`
    }
  })
  for (const m of text.matchAll(BARE_URL)) {
    out += esc(text.slice(at, m.index), at) + m[0].replace(/[*`]/g, '\\$&')
    at = m.index + m[0].length
  }
  return out + esc(text.slice(at), at)
}

/** Escape dollar signs, outside code and addresses, when two of them would be read as a formula. */
export function escapeMath(md: string): string {
  if (!md.includes('$') || !findMathSpans(md).length) return md
  return md.replace(/(`+)(?:(?!\1)[^])*\1|\\[^]|\]\([^)\s]*\)|\$/g, (m) => (m === '$' ? '\\$' : m))
}

/** Escape a line whose start would make it a heading, a list, a fence or a table instead of text. */
export function escapeLineStart(line: string): string {
  if (/^(#{1,6}|[-+*])(\s|$)/.test(line) || /^(>|:{3}|~{3})/.test(line) || /^(=+|-+)\s*$/.test(line)
    || /^([-_*])(\s*\1){2,}\s*$/.test(line) || /^\|?\s*:?-+:?\s*(\|.*)?$/.test(line)) return `\\${line}`
  return line.replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
}

/** A code span whose delimiter is longer than any backtick run inside it. */
export function codeSpan(text: string): string {
  let longest = 0
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length)
  const fence = '`'.repeat(longest + 1)
  const pad = /^`|`$/.test(text) || (/^ .* $/.test(text) && text.trim()) ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/** A URL that cannot end the `(...)` it is written in. */
export const linkTarget = (href: string): string =>
  href.trim().replace(/[()\s<>\\]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`)

function write(pieces: readonly Piece[]): { md: string; text: string } {
  let md = ''
  let text = ''
  const open: Mark[] = []
  const closeTo = (n: number) => {
    while (open.length > n) {
      const m = open.pop()!
      md += m.startsWith('link:') ? `](${linkTarget(m.slice(5))})` : DELIMITER[m] ?? ''
    }
  }
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]!
    const code = p.marks[p.marks.length - 1] === 'code'
    const marks = code ? p.marks.slice(0, -1) : p.marks
    closeTo(commonPrefix(open, marks).length)
    for (const m of marks.slice(open.length)) { open.push(m); md += m.startsWith('link:') ? '[' : DELIMITER[m] ?? '' }
    if (p.br) { md += '\n'; text += '\n'; continue }
    if (code) {
      let body = p.text
      while (pieces[i + 1] && !pieces[i + 1]!.br && commonPrefix(p.marks, pieces[i + 1]!.marks).length === p.marks.length
        && pieces[i + 1]!.marks.length === p.marks.length && !pieces[i + 1]!.raw) body += pieces[++i]!.text
      md += codeSpan(body)
      text += body
      continue
    }
    const inLink = marks.some((m) => m.startsWith('link:'))
    let t = p.raw ? p.text : escapeText(p.text, last2(pieces[i - 1]), first2(pieces[i + 1]), inLink)
    if (!p.raw && !open.length && (i === 0 || pieces[i - 1]!.br)) {
      // The line start is judged with what follows on the line, so `1.` alone in a bold run is left be.
      let rest = ''
      for (let j = i + 1; j < pieces.length && !pieces[j]!.br; j++) rest += pieces[j]!.text
      const line = escapeLineStart(t + rest)
      t = line.slice(0, line.length - rest.length)
    }
    md += t
    text += t
  }
  closeTo(0)
  return { md, text }
}
const last2 = (p: Piece | undefined): string => (!p || p.br ? ' ' : p.text.slice(-1) || ' ')
const first2 = (p: Piece | undefined): string => (!p || p.br ? ' ' : p.text[0] ?? ' ')

/** What a reader of this product sees in one paragraph of Markdown. */
function readBack(md: string): string {
  let out = ''
  const sink: MdSink = {
    open() {}, close() {}, blockGap() {}, fence() {}, directive() {},
    text(s) { out += s },
    leaf(role, d) { out += role === 'br' ? '\n' : role === 'inlineCode' ? d?.text ?? '' : ` {${role}} ` },
  }
  return walkInlineMarkdown(md, sink) ? out : md
}
// Escapes and pictures are left out of the comparison, because surfaces differ in how they show them.
const IMAGE = /!\[(?:[^\]\\]|\\.)*\]\([^)]*\)/g
const squash = (s: string): string => s.replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/\s+/g, '')

/**
 * Write one paragraph. The result is read back with the product's own parser. If a delimiter would
 * show up as text, marks are given up from the least important one, so the words are always right.
 */
export function writeInline(input: readonly Piece[]): string {
  const pieces = hoistPunctuation(normalize(input))
  const written = write(pieces)
  const full = { md: escapeMath(written.md), text: escapeMath(written.text) }
  const readsBack = (w: { md: string; text: string }) => squash(readBack(w.md.replace(IMAGE, ''))) === squash(w.text.replace(IMAGE, ''))
  if (!pieces.some((p) => p.marks.some((m) => m in DELIMITER)) || readsBack(full)) return full.md
  const without = (dropped: readonly Mark[]) => {
    const w = write(pieces.map((p) => ({ ...p, marks: p.marks.filter((m) => !dropped.includes(m)) })))
    return { md: escapeMath(w.md), text: escapeMath(w.text) }
  }
  const strongOnly = without(['mark', 's', 'em'])
  return readsBack(strongOnly) ? strongOnly.md : without(['mark', 's', 'em', 'strong']).md
}
