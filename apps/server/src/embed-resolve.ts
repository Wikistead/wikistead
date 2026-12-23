import type { OpenFgaClient } from '@openfga/sdk'
import type { CheckContext } from '@wikistead/authz'
import { assertPageViewable } from './page-view-gate.js'
import { safeFetch } from './safe-fetch.js'
import { isHostAllowlisted } from './embed-frameability.js'

// Server-side external embed resolution. The check order matters for security:
// (1) the caller must be able to view the page, (2) the host must be on the tenant allowlist (empty
// by default), (3) the fetch goes through the SSRF guard. Returns a size-bounded body. HTML is
// sanitized at render time.

export class EmbedDeniedError extends Error {
  statusCode = 403
  constructor(message = 'forbidden') {
    super(message)
  }
}

export const MAX_EMBED_BYTES = 256 * 1024
// Embeds resolve to oEmbed/unfurl metadata or markup, so only text-like types are accepted. Binary/unknown is rejected.
const ALLOWED_CONTENT_TYPES = ['text/html', 'application/json', 'application/xml', 'text/xml', 'text/plain']

type Fetcher = (url: string) => Promise<Response>

export async function resolveEmbed(
  deps: { fga: OpenFgaClient; fetcher?: Fetcher },
  args: { principal: string; pageId: string; url: string; allowlist: readonly string[]; context?: CheckContext },
): Promise<{ contentType: string; body: string }> {
  // (1) Throws 404 if the page is not viewable, so its existence is not revealed. Later rejections are 403.
  await assertPageViewable(deps.fga, args.principal, args.pageId, args.context)

  // (2) Same host-matching rule as the client, the frameability probe and the /pub frame-src CSP.
  let host: string
  try {
    host = new URL(args.url).hostname
  } catch {
    throw new EmbedDeniedError('invalid url')
  }
  if (!isHostAllowlisted(host, args.allowlist)) throw new EmbedDeniedError('provider not allowlisted')

  // (3) SSRF-guarded fetch with bounded content type and length.
  const res = await (deps.fetcher ?? safeFetch)(args.url)
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  // Every early rejection cancels the body first: an unread stream keeps the upstream socket open.
  if (!ALLOWED_CONTENT_TYPES.includes(contentType)) {
    await res.body?.cancel().catch(() => {})
    throw new EmbedDeniedError('unsupported content-type')
  }
  // Reject early on a declared content-length...
  const declaredLen = Number(res.headers.get('content-length') ?? 0)
  if (declaredLen > MAX_EMBED_BYTES) {
    await res.body?.cancel().catch(() => {})
    throw new EmbedDeniedError('embed too large')
  }
  // ...but do not trust it: read the stream and abort once it exceeds the cap.
  const body = await readBounded(res, MAX_EMBED_BYTES)
  return { contentType, body }
}

// Read up to `maxBytes`, rejecting (not truncating) as soon as the body exceeds it.
async function readBounded(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) {
    const text = await res.text()
    if (text.length > maxBytes) throw new EmbedDeniedError('embed too large')
    return text
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      await reader.cancel()
      throw new EmbedDeniedError('embed too large')
    }
    chunks.push(value)
  }
  const buf = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    buf.set(c, offset)
    offset += c.length
  }
  return new TextDecoder().decode(buf)
}
