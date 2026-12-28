// Rules every import dialect shares.
import { maskCode } from '@wikistead/macro-render'

/** Replace matches that do not start inside a code block or code span. */
export function replaceOutsideCode(
  markdown: string,
  pattern: RegExp,
  replace: (match: RegExpExecArray) => string,
): string {
  const masked = maskCode(markdown)
  let out = ''
  let at = 0
  for (const match of markdown.matchAll(pattern)) {
    if (masked[match.index] !== markdown[match.index]) continue
    out += markdown.slice(at, match.index) + replace(match)
    at = match.index + match[0].length
  }
  return out + markdown.slice(at)
}

/** How paths are compared: macOS archives spell accented and kana names decomposed, links do not. */
export function linkKey(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/**
 * Find what a `[[…]]` target names, the way Obsidian writes them: the path from the vault root, a
 * path relative to the note, or the shortest tail of a path (down to the bare file name). Among
 * several matches the shallowest wins, then the first by name.
 */
export function resolveVaultPath<T>(byPath: ReadonlyMap<string, T>, target: string, fromDir: string): T | undefined {
  let wanted = linkKey(target).replace(/\.md$/, '')
  if (/^\.{1,2}\//.test(wanted)) {
    const stack = fromDir.split('/').slice(0, -1).map(linkKey)
    for (const part of wanted.split('/')) {
      if (part === '..') stack.pop()
      else if (part !== '.') stack.push(part)
    }
    wanted = stack.join('/')
  }
  wanted = wanted.replace(/^\/+/, '')
  const exact = byPath.get(wanted)
  if (exact !== undefined) return exact
  const tail = `/${wanted}`
  let best: string | undefined
  for (const key of byPath.keys()) {
    if (!key.endsWith(tail)) continue
    const depth = key.split('/').length
    const bestDepth = best === undefined ? Infinity : best.split('/').length
    if (depth < bestDepth || (depth === bestDepth && key < best!)) best = key
  }
  return best === undefined ? undefined : byPath.get(best)
}

const FRONTMATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/

/** The `# Heading` a body opens with (after any front matter), and the body without that line. */
export function leadingHeading(markdown: string): { title: string; body: string } | null {
  const front = FRONTMATTER.exec(markdown)?.[0] ?? ''
  const rest = markdown.slice(front.length)
  const m = /^\uFEFF?(?:[ \t]*\r?\n)*#[ \t]+([^\r\n]+?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/.exec(rest)
  if (!m) return null
  return { title: m[1]!.trim(), body: front + rest.slice(m[0].length).replace(/^(?:[ \t]*\r?\n)+/, '') }
}

/** The body without a leading heading that only repeats the page title, or null when it has none. */
export function withoutRepeatedTitle(markdown: string, title: string): string | null {
  const plain = (s: string) => s.replace(/\\(\p{P}|\p{S})/gu, '$1').replace(/\s+/g, ' ').trim().normalize('NFC')
  const heading = leadingHeading(markdown)
  return heading && plain(heading.title) === plain(title) ? heading.body : null
}

/**
 * Whether the text holds an Obsidian comment, which its author does not see when reading: a `%%` pair,
 * or one `%%` opening a line, which hides the rest of the note. Signs shown in code or escaped do not
 * count.
 */
export function hasObsidianComment(markdown: string): boolean {
  const masked = maskCode(markdown)
  const marks = [...masked.matchAll(/(?<!\\)%%/g)]
  return marks.length > 1
    || marks.some((m) => /^[ \t>]*$/.test(masked.slice(masked.lastIndexOf('\n', m.index) + 1, m.index)))
}
