import type { OpenFgaClient } from '@openfga/sdk'
import type { CheckContext } from '@wikistead/authz'
import { assertPageViewable } from './page-view-gate.js'
import { safeFetch } from './safe-fetch.js'

// Whether an allowlisted URL can actually be framed. This depends on the path as well as the host
// (Google Maps only allows `/maps/embed`), and on response headers, so the server checks it.

export type FrameabilityVerdict = 'embeddable' | 'refused'

export class EmbedFrameabilityDeniedError extends Error {
  statusCode = 403
  constructor(message = 'forbidden') {
    super(message)
  }
}

// Cases a header probe cannot handle, keyed by mechanism. `reason` is a closed
// union so this cannot turn into a list of blocked vendors.
export const KNOWN_MECHANISMS = ['redirect'] as const
export type ProbeUnreachableMechanism = (typeof KNOWN_MECHANISMS)[number]

interface ProbeUnreachableEntry {
  readonly test: (u: URL) => boolean
  readonly verdict: FrameabilityVerdict
  readonly reason: ProbeUnreachableMechanism
}

export const PROBE_UNREACHABLE: readonly ProbeUnreachableEntry[] = [
  {
    // safeFetch never follows redirects, so the destination's headers are never seen. Example: the
    // Google Maps share-link shortener redirects to a regular Maps page, which refuses framing.
    test: (u) => u.hostname === 'maps.app.goo.gl' || (/^(?:www\.)?goo\.gl$/i.test(u.hostname) && u.pathname.startsWith('/maps')),
    verdict: 'refused',
    reason: 'redirect',
  },
]

// The server's embed allowlist rule, also used by resolveEmbed. Must match `isAllowlistedEmbed` in
// apps/web/src/editor/macros/embed.ts (subdomains included, case-insensitive, leading dots stripped,
// trailing dots not normalized). Duplicated across runtimes, and both test files cover the same cases.
export function isHostAllowlisted(host: string, allowlist: readonly string[]): boolean {
  const h = host.toLowerCase()
  return allowlist.some((raw) => {
    const entry = raw.trim().toLowerCase().replace(/^\.+/, '')
    return entry !== '' && (h === entry || h.endsWith('.' + entry))
  })
}

// Any `frame-ancestors` other than a wildcard counts as a refusal. We do not check for our own
// origin, since third-party sites do not list it.
export function parseFrameAncestorsRefuses(csp: string | null): boolean {
  if (!csp) return false
  const directive = csp.split(';').map((s) => s.trim()).find((s) => s.toLowerCase().startsWith('frame-ancestors'))
  if (!directive) return false
  const value = directive.slice('frame-ancestors'.length).trim().toLowerCase()
  if (value === '' || value === "'none'") return true
  if (value.includes('*')) return false
  return true // a closed allow-list that (by construction) never names our origin
}

export function xFrameOptionsRefuses(xfo: string | null): boolean {
  const v = (xfo ?? '').trim().toLowerCase()
  return v === 'deny' || v === 'sameorigin'
}

// In-process cache keyed by full URL, shared across tenants since the verdict is a fact about a
// public URL. Positive and negative verdicts have separate TTLs.
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const NEGATIVE_TTL_MS = 60 * 60 * 1000
const MAX_ENTRIES = 5000
interface CacheEntry { verdict: FrameabilityVerdict; expires: number }
const cache = new Map<string, CacheEntry>()

function cacheGet(url: string, now: number): FrameabilityVerdict | undefined {
  const hit = cache.get(url)
  if (!hit) return undefined
  if (hit.expires <= now) { cache.delete(url); return undefined }
  return hit.verdict
}
function cacheSet(url: string, verdict: FrameabilityVerdict, now: number): void {
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  cache.set(url, { verdict, expires: now + (verdict === 'embeddable' ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) })
}
/** Test-only: reset the cache between tests. */
export function clearFrameabilityCache(): void {
  cache.clear()
}

type Fetcher = (url: string) => Promise<Response>

// Page-view check, then provider allowlist, then an SSRF-guarded fetch, in the same order as
// resolveEmbed. Only headers are read, never the body.
export async function checkFrameability(
  deps: { fga: OpenFgaClient; fetcher?: Fetcher },
  args: { principal: string; pageId: string; url: string; allowlist: readonly string[]; context?: CheckContext },
  now = Date.now(),
): Promise<{ verdict: FrameabilityVerdict }> {
  await assertPageViewable(deps.fga, args.principal, args.pageId, args.context)

  let u: URL
  try {
    u = new URL(args.url)
  } catch {
    throw new EmbedFrameabilityDeniedError('invalid url')
  }
  if (!isHostAllowlisted(u.hostname, args.allowlist)) throw new EmbedFrameabilityDeniedError('provider not allowlisted')

  const cached = cacheGet(args.url, now)
  if (cached) return { verdict: cached }

  const known = PROBE_UNREACHABLE.find((e) => e.test(u))
  if (known) {
    cacheSet(args.url, known.verdict, now)
    return { verdict: known.verdict }
  }

  // Fail open when the probe cannot answer: a missed refusal shows a blank frame, while a false
  // refusal would hide an embed that works.
  let verdict: FrameabilityVerdict = 'embeddable'
  try {
    const res = await (deps.fetcher ?? safeFetch)(args.url)
    void res.body?.cancel().catch(() => {}) // headers only, so never buffer or parse the body
    if (xFrameOptionsRefuses(res.headers.get('x-frame-options')) || parseFrameAncestorsRefuses(res.headers.get('content-security-policy'))) {
      verdict = 'refused'
    }
  } catch {
    // fail open
  }
  cacheSet(args.url, verdict, now)
  return { verdict }
}
