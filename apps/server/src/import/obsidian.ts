// The Obsidian dialect: pure transforms over the IR the shared importer builds. A vault is a folder of
// Markdown, so traversal and materialisation are shared and these functions only rewrite bodies.
//
//   [[Note]] / [[Note|label]]  → link to the imported note, matched by path or name as Obsidian
//                                writes them. Unresolved links stay as text and are counted.
//   [[Note#heading]]           → link resolves, but the anchor is dropped and reported (anchors derive
//                                from headings, so a guessed one could be wrong).
//   ![[image.png]]             → the attachment.
//   ![[Note]]                  → a link plus a degradation entry.
//   YAML frontmatter           → passed through, since `tags:` already matches our tag notation.
//   %%…%%                      → kept, and the page stays an unpublished draft (see `holdCommentedPages`).
//   .canvas / dataview         → reported as degradations. Dataview fences keep their source.
import type { ImportDegradation, ImportNode } from './index.js'
import { replaceOutsideCode, resolveVaultPath } from './shared.js'

/** A vault note's own name, which `[[…]]` refers to. Obsidian matches on the basename, ignoring case. */
export function noteNameOf(dir: string): string {
  const base = dir.slice(dir.lastIndexOf('/') + 1)
  return base
}

// Inside a table Obsidian writes the label's pipe as `\|`.
// The target is empty in `[[#Heading]]`, a link within the note itself.
const WIKILINK = /(!?)\[\[([^\]|#\\\n]*)(#[^\]|\\\n]+)?(?:\\?\|([^\]\n]*))?\]\]/g

export interface WikilinkResolution {
  /** note path (see `linkKey`) → the value to put in the link target, already rewritten. */
  hrefByName: Map<string, string>
  /** Where `[[#Heading]]` points: the page being rewritten. */
  selfHref?: string
  /** attachment path (see `linkKey`) → the markdown to inline, e.g. `![alt](wks-attachment:id)`. */
  embedByName: Map<string, string>
}

/**
 * Rewrite one node's wikilinks, returning degradations instead of logging them. `deadLinks` counts
 * links that point outside the import. They are left as written, like `/p/<oldId>` links.
 */
export function rewriteWikilinks(
  markdown: string,
  node: { title: string; dir?: string },
  resolve: WikilinkResolution,
): { markdown: string; degraded: ImportDegradation[]; deadLinks: number } {
  const degraded: ImportDegradation[] = []
  let deadLinks = 0
  const out = replaceOutsideCode(markdown, WIKILINK, (match) => {
    const [whole, bang, rawTarget = '', anchor, label] = match
    const target = rawTarget.trim()
    if (!target) {
      // A link within the note keeps pointing at its page. The position in it is lost, like any anchor.
      if (!anchor || !resolve.selfHref) return whole
      const isBlockRef = anchor.startsWith('#^')
      degraded.push({
        node: node.title,
        code: isBlockRef ? 'blockRefDropped' : 'headingAnchorDropped',
        what: isBlockRef ? 'wikilink block reference dropped' : 'wikilink heading anchor dropped',
        detail: anchor,
        params: { target, anchor },
      })
      return `[${label || anchor.replace(/^#\^?/, '')}](${resolve.selfHref})`
    }
    const find = <T>(map: ReadonlyMap<string, T>): T | undefined => resolveVaultPath(map, target, node.dir ?? '')
    const isEmbed = bang === '!'

    if (isEmbed) {
      // An embed of a file is an attachment. An embed of a note degrades to a link.
      const inline = find(resolve.embedByName)
      if (inline) {
        // `![[pic.png|300]]` carries an Obsidian-only display size or caption. The image is kept and
        // the dropped size is reported.
        if (label) degraded.push({ node: node.title, code: 'embedSizeDropped',
          what: 'embed display size or caption dropped', detail: `${target}|${label}`, params: { target, label } })
        return inline
      }
      const href = find(resolve.hrefByName)
      if (href) {
        // Report the section too: `![[Runbook#Rollback]]` becomes a link to the whole page.
        degraded.push({ node: node.title, code: 'noteEmbedBecameLink',
          what: 'note embed became a link', detail: `${target}${anchor ?? ''}`,
          params: { target, section: anchor ?? '' } })
        return `[${label || target}](${href})`
      }
      deadLinks++
      return whole // neither a known note nor a known file: leave it verbatim and count it
    }

    const href = find(resolve.hrefByName)
    if (!href) {
      // A link to a file rather than a note.
      const file = find(resolve.embedByName)
      if (file) return `[${label || target}](${file.slice(file.lastIndexOf('](') + 2, -1)})`
      deadLinks++
      return whole
    }
    if (anchor) {
      // `#^id` is a block reference, which has no equivalent here, so it gets its own code.
      const isBlockRef = anchor.startsWith('#^')
      degraded.push({
        node: node.title,
        code: isBlockRef ? 'blockRefDropped' : 'headingAnchorDropped',
        what: isBlockRef ? 'wikilink block reference dropped' : 'wikilink heading anchor dropped',
        detail: `${target}${anchor}`,
        params: { target, anchor },
      })
    }
    return `[${label || target}](${href})`
  })
  return { markdown: out, degraded, deadLinks }
}

// Obsidian callouts (`> [!warning] Title`) convert to `:::warning[Title]` blocks. Types with no
// equivalent are mapped to `note` and reported.
const CALLOUT_TYPES = new Map<string, string>([
  ['note', 'note'], ['info', 'info'], ['todo', 'note'], ['abstract', 'note'], ['summary', 'note'],
  ['tip', 'tip'], ['hint', 'tip'], ['important', 'tip'], ['success', 'tip'], ['check', 'tip'], ['done', 'tip'],
  ['question', 'note'], ['help', 'note'], ['faq', 'note'], ['example', 'note'], ['quote', 'note'], ['cite', 'note'],
  ['warning', 'warning'], ['caution', 'warning'], ['attention', 'warning'],
  ['danger', 'danger'], ['error', 'danger'], ['failure', 'danger'], ['fail', 'danger'], ['missing', 'danger'], ['bug', 'danger'],
])
const CALLOUT_HEAD = /^(\s*)>\s*\[!([A-Za-z]+)\]([+-]?)\s*(.*)$/

export function convertVaultCallouts(
  markdown: string,
  node: { title: string },
): { markdown: string; degraded: ImportDegradation[] } {
  const degraded: ImportDegradation[] = []
  const lines = markdown.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const head = CALLOUT_HEAD.exec(lines[i]!)
    if (!head) { out.push(lines[i]!); continue }
    const [, , rawType, fold, title] = head
    const kind = rawType!.toLowerCase()
    const mapped = CALLOUT_TYPES.get(kind)
    if (!mapped) { out.push(lines[i]!); continue } // unrecognised callout: leave the quote alone
    // A line of `:::` in the body would end the callout there, so the quote stays as it is.
    let end = i + 1
    while (end < lines.length && /^\s*>/.test(lines[end]!)) end++
    if (lines.slice(i + 1, end).some((l) => /^\s*>\s?:{3}/.test(l))) {
      degraded.push({ node: node.title, code: 'calloutBecameQuote', what: 'callout became a quote', detail: '1 callout(s)', params: { count: 1 } })
      out.push(...lines.slice(i, end))
      i = end - 1
      continue
    }
    if (mapped === 'note' && kind !== 'note') {
      degraded.push({ node: node.title, code: 'calloutTypeMapped',
        what: `callout type "${kind}" has no equivalent — shown as a note`, detail: kind, params: { kind } })
    }
    if (fold) {
      // `>[!note]-` is collapsed. Our panels do not fold, so report it.
      degraded.push({ node: node.title, code: 'calloutExpanded',
        what: 'collapsible callout is shown expanded', detail: kind, params: { kind } })
    }
    // Consume the rest of the block quote as the body.
    const body: string[] = []
    let j = i + 1
    for (; j < lines.length; j++) {
      const cont = /^\s*>\s?(.*)$/.exec(lines[j]!)
      if (!cont) break
      body.push(cont[1]!)
    }
    // A callout's label is plain text and cannot hold `]`. A title written with Markdown opens the body
    // instead, where its links and formatting work.
    const label = title!.trim()
    if (/[\[\]`*]/.test(label)) {
      out.push(`:::${mapped}`, body.length && !label.includes('*') ? `**${label}**` : label)
      if (body.length) out.push('')
      degraded.push({ node: node.title, code: 'calloutTitleMoved',
        what: 'formatted callout title moved into the callout', detail: label, params: { title: label } })
    } else {
      out.push(`:::${mapped}${label ? `[${label}]` : ''}`)
    }
    out.push(...body)
    out.push(':::')
    i = j - 1
  }
  return { markdown: out.join('\n'), degraded }
}

/**
 * Vault constructs with no representation here, reported per node. The body is left unchanged.
 */
export function detectVaultDegradations(node: { title: string; markdown: string }): ImportDegradation[] {
  const out: ImportDegradation[] = []
  const fences = node.markdown.match(/^```(dataview|dataviewjs)\b/gm)
  if (fences) {
    out.push({
      node: node.title,
      code: 'dataviewKeptAsSource',
      what: 'Dataview query kept as source',
      detail: `${fences.length} block(s) — the query text is preserved and renders as a code block`,
      params: { count: fences.length },
    })
  }
  // Inline Dataview expressions are reported too.
  const inlineDv = node.markdown.match(/`=[^`\n]+`/g)
  if (inlineDv) {
    out.push({
      node: node.title,
      code: 'inlineDataviewKept',
      what: 'inline Dataview expression kept as text',
      detail: `${inlineDv.length} expression(s)`,
      params: { count: inlineDv.length },
    })
  }
  // `<details>` and a stray `<aside>` stay raw HTML, which renders as literal markup here.
  const rawBlocks = node.markdown.match(/<(aside|details|summary)\b/gi)
  if (rawBlocks) {
    const tags = [...new Set(rawBlocks.map((t) => t.replace('<', '').toLowerCase()))].join(', ')
    out.push({
      node: node.title,
      code: 'rawHtmlKept',
      what: 'raw HTML block kept as text',
      detail: `${rawBlocks.length} tag(s): ${tags}`,
      params: { count: rawBlocks.length, tags },
    })
  }
  // Obsidian block ids (`^id`) stay in the text as visible noise.
  const blockIds = node.markdown.match(/(?:^|\s)\^[A-Za-z0-9-]+\s*$/gm)
  if (blockIds) {
    out.push({
      node: node.title,
      code: 'blockIdLeft',
      what: 'block identifier (^id) left in the text',
      detail: `${blockIds.length} paragraph(s)`,
      params: { count: blockIds.length },
    })
  }
  return out
}

// The Obsidian Excalidraw plugin stores drawings as `Name.excalidraw.md` with the scene JSON under
// `## Drawing`. The scene is lifted into an excalidraw macro when readable. The `compressed-json`
// variant is not supported and is reported.
const EXCALIDRAW_NOTE = /\.excalidraw\.md$/i
const DRAWING_JSON = /```json\s*\n([\s\S]*?)\n```/
const DRAWING_COMPRESSED = /```compressed-json/

export function isExcalidrawNote(path: string): boolean { return EXCALIDRAW_NOTE.test(path) }

export function convertExcalidrawNote(
  markdown: string,
  node: { title: string },
): { markdown: string; degraded: ImportDegradation[] } {
  const degraded: ImportDegradation[] = []
  const scene = DRAWING_JSON.exec(markdown)?.[1]
  if (scene) {
    // Must parse, or the macro would be broken.
    try {
      JSON.parse(scene)
      return { markdown: ['```excalidraw', scene.trim(), '```', ''].join('\n'), degraded }
    } catch { /* fall through to the report */ }
  }
  const compressed = DRAWING_COMPRESSED.test(markdown)
  degraded.push({
    node: node.title,
    code: compressed ? 'excalidrawCompressed' : 'excalidrawUnreadable',
    what: compressed
      ? 'Excalidraw drawing is stored compressed and was kept as its source'
      : 'Excalidraw drawing could not be read and was kept as its source',
    detail: node.title,
  })
  return { markdown, degraded }
}

/** `.canvas` files are not pages, so report each one. */
export function canvasDegradations(fileNames: readonly string[]): ImportDegradation[] {
  return fileNames
    .filter((n) => n.toLowerCase().endsWith('.canvas'))
    .map((n) => ({ node: n, code: 'canvasNotImported' as const,
      what: 'Canvas file not imported', detail: 'Canvas has no Markdown representation' }))
}

/**
 * Serialise adapter-supplied frontmatter onto the body. Never rewrites an existing block.
 */
export function withFrontmatter(markdown: string, frontmatter: Record<string, unknown> | undefined): string {
  if (!frontmatter || Object.keys(frontmatter).length === 0) return markdown
  if (/^---\r?\n/.test(markdown)) return markdown // the body already has its own block; leave it
  const lines = Object.entries(frontmatter).map(([k, v]) =>
    Array.isArray(v) ? `${k}: [${v.map((x) => String(x)).join(', ')}]` : `${k}: ${String(v)}`)
  return `---\n${lines.join('\n')}\n---\n\n${markdown}`
}

/**
 * Vault-internal directories: they produce neither pages nor attachments. `.trash` would resurrect
 * deleted notes, and `.git` would arrive as object files.
 */
const IGNORED_VAULT_DIRS: readonly string[] = ['.obsidian', '.trash', '.git', '__macosx']

export function isIgnoredPath(path: string): boolean {
  return path.toLowerCase().split('/').some((seg) => IGNORED_VAULT_DIRS.includes(seg))
}

/**
 * Vault attachments live in one folder instead of `<dir>/images/` beside each note, so the shared
 * builder does not find them. This collects every file not already a page or attachment so `![[…]]`
 * can resolve. The caller attaches them to the first root node so they go through the usual quota and
 * sniff checks. The embed map spans all nodes.
 */
export function vaultAttachments(
  files: Record<string, Uint8Array>,
  opts: { claimed: ReadonlySet<string>; mimeOf: (name: string) => string },
): { relPath: string; name: string; bytes: Uint8Array; mime: string }[] {
  const out: { relPath: string; name: string; bytes: Uint8Array; mime: string }[] = []
  for (const [path, bytes] of Object.entries(files)) {
    if (opts.claimed.has(path)) continue
    const lower = path.toLowerCase()
    // Pages, the manifest and Canvas files are not attachments (Canvas is reported separately).
    if (lower.endsWith('.md') || lower.endsWith('.canvas') || path === 'manifest.json') continue
    // Skip vault config such as `.obsidian/` so settings and theme files are not imported as attachments.
    if (isIgnoredPath(lower)) continue
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (!name) continue
    out.push({ relPath: path, name, bytes, mime: opts.mimeOf(name) })
  }
  return out
}

/** Every node in an IR tree, depth-first. */
export function walkNodes(roots: readonly ImportNode[]): ImportNode[] {
  const out: ImportNode[] = []
  const visit = (n: ImportNode) => { out.push(n); n.children.forEach(visit) }
  roots.forEach(visit)
  return out
}
