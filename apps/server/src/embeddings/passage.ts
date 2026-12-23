// The text a page's vector is computed from: `<title>\n<headings>\n<start of body>` of the published
// markdown, without front matter. The model reads about 512 tokens. The body is cut by characters
// (CJK is roughly one token per character) and the service truncates the rest (`--auto-truncate`).
import { createHash } from 'node:crypto'

const BODY_CHARS = 1600
const MAX_HEADINGS = 20

export function stripFrontmatter(md: string): string {
  if (!md.startsWith('---')) return md
  const end = md.indexOf('\n---', 3)
  if (end < 0) return md
  const after = md.indexOf('\n', end + 4)
  return after < 0 ? '' : md.slice(after + 1)
}

export function passageText(title: string, publishedMd: string): string {
  const body = stripFrontmatter(publishedMd)
  const headings: string[] = []
  for (const line of body.split('\n')) {
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) headings.push(m[1]!)
    if (headings.length >= MAX_HEADINGS) break
  }
  const plain = body.replace(/\s+/g, ' ').trim().slice(0, BODY_CHARS)
  return [title.trim(), headings.join(' / '), plain].filter(Boolean).join('\n')
}

/** Hash of the embedded text and model. An equal hash means the stored vector is current. */
export function contentHash(model: string, text: string): string {
  return createHash('sha256').update(model).update('\n').update(text).digest('hex')
}

// Vectors are stored as little-endian float32 (4 bytes a dimension): 1.5 KB for 384 dimensions.
export function encodeVector(v: number[]): Buffer {
  const buf = Buffer.alloc(v.length * 4)
  v.forEach((x, i) => buf.writeFloatLE(x, i * 4))
  return buf
}

export function decodeVector(buf: Uint8Array): number[] {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  const out: number[] = new Array(b.length / 4)
  for (let i = 0; i < out.length; i++) out[i] = b.readFloatLE(i * 4)
  return out
}
