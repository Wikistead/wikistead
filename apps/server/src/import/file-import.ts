// Single-file import (Markdown, HTML, Word). A file becomes a synthetic one-page archive and goes
// through the same `prepareFiles` -> `buildIR` -> materializer pipeline as a ZIP, so it gets the
// same link rewrite, attachment checks, authz and report.
//   Markdown -> `<stem>.md` verbatim.
//   HTML     -> sanitized, converted to Markdown as `<stem>/index.md`, plus `<stem>/images/<n>.<ext>`
//               for embedded `data:` raster images.
//   DOCX     -> unpacked by `streamingUnzip` under the size limits, packed again, converted by mammoth
//               in a worker (./docx.ts), then the HTML path.
// The type is decided by content. The file name only breaks ties.
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { sanitizeExportHtml } from '../render/sanitize.js'
import { htmlToMarkdown, parseHtml, genericHtmlDialect, embeddedDegradation, EMBEDDED_TAGS } from './html-to-markdown.js'
import { escapeText, linkTarget } from './html-inline.js'
import { convertDocxInWorker, DocxConversionError, UNSUPPORTED_IMAGE_SRC } from './docx.js'
import { prepareImport, prepareFiles, streamingUnzip, ImportTooLargeError, ImportInvalidError, type PreparedImport, type ImportDegradation, dropRepeatedTitles } from './index.js'
import { walkNodes } from './obsidian.js'
import { readIntEnv } from '../env-number.js'

const MiB = 1024 * 1024
// Same limit for every plan. Read on each call so it can be changed without a rebuild.
export const importMaxTextFileBytes = (): number => readIntEnv('IMPORT_MAX_TEXT_FILE_BYTES', process.env.IMPORT_MAX_TEXT_FILE_BYTES, 10 * MiB, { min: 0 })
export const importMaxDocxBytes = (): number => readIntEnv('IMPORT_MAX_DOCX_BYTES', process.env.IMPORT_MAX_DOCX_BYTES, 50 * MiB, { min: 0 })

/** What a single uploaded file turned out to be. */
export type ImportFileKind = 'zip' | 'docx' | 'markdown' | 'html'

/** The stable problem codes. The screen maps each to its own sentence. */
export type ImportFileErrorCode =
  | 'unsupported_type' | 'legacy_doc' | 'file_too_large' | 'docx_unreadable' | 'conversion_timed_out' | 'not_utf8'

export class ImportFileError extends Error {
  readonly status: 400 | 413
  constructor(readonly code: ImportFileErrorCode, message: string, readonly limitBytes?: number) {
    super(message)
    this.name = 'ImportFileError'
    this.status = code === 'file_too_large' ? 413 : 400
  }
}

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]
const TEXT_MD = /\.(md|markdown|txt)$/i
const TEXT_HTML = /\.html?$/i

function startsWith(b: Uint8Array, magic: readonly number[]): boolean {
  return b.length >= magic.length && magic.every((m, i) => b[i] === m)
}
const isZip = (b: Uint8Array) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05) && (b[3] === 0x04 || b[3] === 0x06)

/** Entry names from the ZIP directory, without inflating. Unreadable ZIPs are left to the archive path. */
function zipEntryNames(b: Uint8Array): string[] {
  const names: string[] = []
  try { unzipSync(b, { filter: (f) => { names.push(f.name); return false } }) } catch { /* the archive path reports it */ }
  return names
}

const looksLikeDocx = (names: readonly string[]) => names.includes('[Content_Types].xml') && names.includes('word/document.xml')

/** Decode as UTF-8, or null when the bytes are not UTF-8 text (invalid sequences or a NUL byte). */
function utf8Text(b: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(b)
    return text.includes('\u0000') ? null : text
  } catch { return null }
}

/** A label for the tree: the file's base name without its extension. Never a write path. */
export function fileStem(fileName: string | null | undefined): string {
  const base = (fileName ?? '').split(/[\\/]/).pop() ?? ''
  const stem = base.replace(/\.[^.]*$/, '').trim()
  return stem || 'Untitled'
}

/**
 * Decide what a file is, by content first. Throws `ImportFileError` for a legacy `.doc`, a file
 * that is not UTF-8 text, and anything else this importer does not read.
 */
export function sniffImportFile(bytes: Uint8Array, fileName: string | null | undefined): ImportFileKind {
  const name = fileName ?? ''
  if (isZip(bytes)) return looksLikeDocx(zipEntryNames(bytes)) ? 'docx' : 'zip'
  if (startsWith(bytes, OLE_MAGIC)) throw new ImportFileError('legacy_doc', 'legacy Word (.doc) files are not imported')
  const text = utf8Text(bytes)
  const namedText = TEXT_MD.test(name) || TEXT_HTML.test(name)
  if (text == null) {
    throw namedText
      ? new ImportFileError('not_utf8', 'the file is not UTF-8 text')
      : new ImportFileError('unsupported_type', 'unsupported file type')
  }
  if (TEXT_MD.test(name)) return 'markdown'
  if (TEXT_HTML.test(name) || /^\s*(<!doctype\s+html|<html[\s>])/i.test(text.replace(/^﻿/, '').slice(0, 1024))) return 'html'
  throw new ImportFileError('unsupported_type', 'unsupported file type')
}

/**
 * Size limit for a file name, used when issuing an upload (only name and declared length are known).
 * `prepareAnyImport` does the authoritative check by content.
 */
export function declaredFileLimit(fileName: string): { kind: ImportFileKind; limit: number | null } {
  if (/\.zip$/i.test(fileName)) return { kind: 'zip', limit: null }
  if (/\.docx$/i.test(fileName)) return { kind: 'docx', limit: importMaxDocxBytes() }
  if (TEXT_MD.test(fileName)) return { kind: 'markdown', limit: importMaxTextFileBytes() }
  if (TEXT_HTML.test(fileName)) return { kind: 'html', limit: importMaxTextFileBytes() }
  if (/\.doc$/i.test(fileName)) throw new ImportFileError('legacy_doc', 'legacy Word (.doc) files are not imported')
  throw new ImportFileError('unsupported_type', 'unsupported file type')
}

function enforceLimit(kind: ImportFileKind, size: number): void {
  const limit = kind === 'docx' ? importMaxDocxBytes() : kind === 'zip' ? null : importMaxTextFileBytes()
  if (limit != null && size > limit) throw new ImportFileError('file_too_large', `the file exceeds ${limit} bytes`, limit)
}

/**
 * Read any upload: an archive or a single file. `fileName` may be null for ZIP-only callers, since a DOCX
 * is still recognised by content.
 */
export async function prepareAnyImport(bytes: Uint8Array, fileName: string | null | undefined): Promise<PreparedImport> {
  const kind = sniffImportFile(bytes, fileName)
  enforceLimit(kind, bytes.length)
  if (kind === 'zip') return prepareImport(bytes)
  const stem = fileStem(fileName)
  if (kind === 'markdown') {
    // Same as `<stem>.md` inside a ZIP.
    const prepared = prepareFiles({ [`${stem}.md`]: bytes })
    return { ...prepared, sourceKind: 'file-md' }
  }
  if (kind === 'html') {
    const html = utf8Text(bytes)!.replace(/^﻿/, '')
    return singlePage(stem, htmlPage(html, stem, null), 'file-html')
  }
  return singlePage(stem, await docxPage(bytes, stem), 'file-docx')
}

interface ConvertedPage { title: string; markdown: string; images: { path: string; bytes: Uint8Array }[]; degraded: ImportDegradation[] }

/** Wrap one converted page as the synthetic archive `<stem>/index.md` + `<stem>/images/*`. */
function singlePage(stem: string, page: ConvertedPage, sourceKind: 'file-html' | 'file-docx'): PreparedImport {
  // `/` cannot appear in a stem (fileStem splits on it), so `<dir>/index.md` is one page, never two.
  const dir = stem.replace(/^\.+/, '_')
  const entries: Record<string, Uint8Array> = { [`${dir}/index.md`]: strToU8(page.markdown) }
  for (const img of page.images) entries[`${dir}/${img.path}`] = img.bytes
  const prepared = prepareFiles(entries, { comments: false })
  // The tree builder titles pages after their directory, so use the document's own title.
  const [node] = walkNodes(prepared.ir.roots)
  if (node) node.title = page.title
  return { ...prepared, sourceKind, extraDegradations: [...page.degraded, ...prepared.extraDegradations] }
}

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i
const DATA_EXT: Record<string, string> = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp' }

/**
 * Sanitize, then convert, so scripts, handlers, `javascript:` URLs, inline SVG, `style` and
 * non-raster `data:` URLs are gone before conversion. Rendering sanitizes again.
 *
 * `docx` holds the images a DOCX conversion extracted, keyed by `images/<n>.<ext>`, and is null for plain HTML.
 */
function htmlPage(dirtyHtml: string, title: string, docx: { images: Map<string, Uint8Array>; unsupported: Map<string, string> } | null): ConvertedPage {
  const clean = sanitizeExportHtml(dirtyHtml)
  const images: ConvertedPage['images'] = []
  const missing = new Set<string>()
  const dialect = genericHtmlDialect({
    image: (src, alt, walk) => {
      if (docx) {
        const kept = docx.images.get(src)
        if (kept) { images.push({ path: src, bytes: kept }); return `![${alt}](${src})` }
        if (src.startsWith(UNSUPPORTED_IMAGE_SRC)) {
          const type = docx.unsupported.get(src) ?? 'unknown'
          walk.degraded.push({ node: walk.title, code: 'docxImageUnsupported',
            what: 'image in a format this product does not show, not imported', detail: type, params: { type } })
          return escapeText(`[image not imported: ${type}]`)
        }
      }
      const data = DATA_IMAGE.exec(src)
      if (data) {
        const path = `images/${images.length + 1}.${DATA_EXT[data[1]!.toLowerCase()]}`
        images.push({ path, bytes: new Uint8Array(Buffer.from(data[2]!.replace(/\s+/g, ''), 'base64')) })
        return `![${alt}](${path})`
      }
      if (/^https?:\/\//i.test(src)) {
        // The server never fetches remote images. They stay links and are reported.
        walk.degraded.push({ node: walk.title, code: 'remoteImageKept',
          what: 'remote image left as a link, not imported', detail: src, params: { url: src } })
        return `![${alt}](${linkTarget(src)})`
      }
      // A relative path refers to a file a single upload cannot carry, so report it as a missing attachment.
      if (!missing.has(src)) {
        missing.add(src)
        const file = src.split(/[\\/]/).pop() || src
        walk.degraded.push({ node: walk.title, code: 'attachmentLinkMissing',
          what: 'link to an attached file the export does not carry', detail: file, params: { file } })
      }
      return `![${alt}](${linkTarget(src)})`
    },
  })
  const { markdown, degraded } = htmlToMarkdown(clean, title, dialect)
  // The sanitizer removes embedded content, so what it removed is read from the original.
  const embedded = new Set<string>()
  for (const el of parseHtml(dirtyHtml).querySelectorAll(EMBEDDED_TAGS.join(','))) {
    const src = el.getAttribute('src') ?? el.getAttribute('data') ?? ''
    const report = embeddedDegradation(title, el.rawTagName.toLowerCase(), /^data:/i.test(src) ? '' : src)
    if (embedded.has(report.detail!)) continue
    embedded.add(report.detail!)
    degraded.push(report)
  }
  return { title, markdown, images, degraded }
}

/** `docProps/core.xml`'s `dc:title`, when the document has a non-empty one. */
function docxTitle(entries: Record<string, Uint8Array>): string | null {
  const core = entries['docProps/core.xml']
  if (!core) return null
  const m = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/.exec(strFromU8(core))
  if (!m) return null
  const t = m[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim()
  return t || null
}

/** What a mammoth message says was left behind, as a short kind for the report. */
function droppedKind(message: string): string {
  // "Unrecognised paragraph style: ..." and "Paragraph style with ID ... was referenced but not defined"
  // are the same loss (the style's look), so they share one kind.
  const style = /\b(paragraph|run|table) style\b/i.exec(message)
  if (style) return `${style[1]!.toLowerCase()} style`
  const element = /element was ignored: ([\w:-]+)/i.exec(message) ?? /Unrecognised element: ([\w:-]+)/i.exec(message)
  if (element) return element[1]!
  return message.replace(/\s+/g, ' ').slice(0, 80)
}

async function docxPage(bytes: Uint8Array, stem: string): Promise<ConvertedPage> {
  // A ZIP can be built so that two readers find different content in it. mammoth therefore never gets the
  // uploaded bytes, only a new archive of the parts that were unpacked here under the size limits.
  let title = stem
  let undrawn: string[]
  let checked: Uint8Array
  try {
    const entries = streamingUnzip(bytes)
    title = docxTitle(entries) ?? stem
    undrawn = undrawnParts(entries)
    checked = zipSync(entries, { level: 0 })
  } catch (e) {
    if (e instanceof ImportTooLargeError) throw e
    throw new ImportFileError('docx_unreadable', `the Word file could not be read: ${e instanceof Error ? e.message : String(e)}`)
  }
  let converted
  try {
    converted = await convertDocxInWorker(checked)
  } catch (e) {
    if (e instanceof DocxConversionError) {
      throw e.failure === 'timed_out'
        ? new ImportFileError('conversion_timed_out', e.message)
        : new ImportFileError('docx_unreadable', e.message)
    }
    throw e
  }
  const kept = new Map<string, Uint8Array>()
  const unsupported = new Map<string, string>()
  for (const img of converted.images) {
    if (img.ext && img.bytes) kept.set(`images/${img.index}.${img.ext}`, img.bytes)
    else unsupported.set(`${UNSUPPORTED_IMAGE_SRC}${img.index}`, img.contentType || 'unknown')
  }
  const page = htmlPage(converted.html, title, { images: kept, unsupported })
  // Report each kind of mammoth warning once.
  const seen = new Set<string>()
  for (const m of converted.messages) {
    if (m.type !== 'warning' && m.type !== 'error') continue
    // Already reported as `docxImageUnsupported`.
    if (/^Image of type /i.test(m.message)) continue
    const kind = droppedKind(m.message)
    if (seen.has(kind)) continue
    seen.add(kind)
    page.degraded.push({ node: title, code: 'docxContentDropped',
      what: 'Word content not carried over', detail: m.message, params: { kind } })
  }
  for (const kind of undrawn) {
    page.degraded.push({ node: title, code: 'docxContentDropped', what: 'Word content not carried over', detail: kind, params: { kind } })
  }
  return page
}

/** Parts of a Word file mammoth leaves out without a message. */
function undrawnParts(entries: Record<string, Uint8Array>): string[] {
  const has = (part: RegExp, content: RegExp) =>
    Object.entries(entries).some(([path, bytes]) => part.test(path) && content.test(strFromU8(bytes)))
  const words = /<w:t(?: [^>]*)?>[^<]*\p{L}/u
  return [
    ...(has(/^word\/comments\.xml$/, /<w:comment[ >]/) ? ['comments'] : []),
    ...(has(/^word\/header\d*\.xml$/, words) ? ['page header'] : []),
    ...(has(/^word\/footer\d*\.xml$/, words) ? ['page footer'] : []),
  ]
}

/** Map an import failure to the stable code stored on the job row. */
export function importErrorCode(e: unknown): string | null {
  if (e instanceof ImportFileError) return e.code
  if (e instanceof ImportTooLargeError) return 'archive_too_large'
  if (e instanceof ImportInvalidError) return 'invalid_archive'
  return null
}
