// Privacy redactor for error reports, installed by error-tracking.ts. No SDK import, so it can be
// unit-tested directly. Reports keep what broke and where, never who or with what: bodies, cookies,
// headers, query strings, user and breadcrumbs are dropped, and remaining free text is pattern-redacted.

const REDACTED = '[redacted]'
const EMAIL = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g
// Error text can quote an address ("connect ECONNREFUSED 203.0.113.9:443"; an IPv6 one comes as "2001:db8::9:443", with no brackets).
const IPV4 = /(?:\d{1,3}\.){3}\d{1,3}/g
const isIpv4 = (s: string): boolean => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every((o) => Number(o) <= 255)
// A run of characters an IPv6 address could sit in, glued to a label or a port. A dot belongs to it only before a digit.
const COLON_RUN = /(?:[0-9a-z]|:|\.(?=\d))+/gi

/** Redacts the IPv6 addresses in one colon run, each with its port. A clock time, `std::vector` and `page:view` stay. One pass, so a hostile run is not slow. */
function redactIpv6(run: string): string {
  if (!run.includes(':')) return run
  const out: string[] = []
  let part: string[] = []
  const flush = () => {
    if (part.length === 0) return
    const text = part.join(':')
    const groups = isIpv4(part[part.length - 1] as string) ? part.length + 1 : part.length
    out.push(/[0-9a-f]/i.test(text) && (text.includes('::') || groups >= 8) ? REDACTED : text)
    part = []
  }
  for (const group of run.split(':')) {
    const v4 = isIpv4(group)
    if (!v4 && !/^[0-9a-f]{0,4}$/i.test(group)) { flush(); out.push(group); continue }
    part.push(group)
    if (v4) flush() // a dotted tail ends the address. What follows is a port
  }
  flush()
  return out.join(':')
}
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const JWT = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g
// `?token=…`, `&secret=…`, `token: abc` inside a message.
const KEYED = /\b(token|secret|password|passwd|apikey|api_key|key|code|sig|signature|auth|session)(=|:\s*)[^\s&"',;]+/gi
const OPAQUE_RUN = /[A-Za-z0-9_-]{32,}/g
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>)]+/gi
// A share link's id is the credential (a v4 UUID, which the opaque-run rule keeps), and an OpenFGA error
// quotes the tuple it was asked about: `share_link:<id>`, or the guest principal `guest:<id>` built from it.
const SHARE_LINK_REF = /\b(share_link|guest):[A-Za-z0-9_-]+/g
// The path segment after these is a share link id (apps/server/src/log-url.ts masks the same paths in the request log).
const SHARE_PATH_WORDS = new Set(['share', 'share-links'])
const SENSITIVE_KEY = /cookie|authorization|token|secret|password|passwd|email|body|content|credential|session|api[-_]?key|signature/i

/** Path segment that looks like a credential (share token, signed id), as opposed to a route word or a UUID. */
function opaqueSegment(seg: string): boolean {
  if (UUID.test(seg)) return false
  return /^[A-Za-z0-9_\-.~%]{20,}$/.test(seg)
}

/** Strips query string and fragment, and replaces credential-shaped path segments. */
export function redactUrl(raw: string): string {
  let rest = raw
  let origin = ''
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/i.exec(raw)
  if (m) {
    origin = (m[1] as string).replace(/\/\/[^@/]*@/, '//') // userinfo
    rest = m[2] as string
  }
  const path = rest.split(/[?#]/, 1)[0] ?? ''
  const segs = path.split('/')
  const safe = segs.map((s, i) => (opaqueSegment(s) || (i > 0 && SHARE_PATH_WORDS.has(segs[i - 1] as string) && s !== '') ? ':token' : s)).join('/')
  return origin + safe
}

/** Redacts credential- and identity-shaped substrings in free text. */
export function redactText(text: string): string {
  return text
    .replace(URL_IN_TEXT, (u) => redactUrl(u))
    .replace(SHARE_LINK_REF, (_m, kind: string) => `${kind}:${REDACTED}`)
    .replace(BEARER, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(KEYED, (_m, k: string, sep: string) => `${k}${sep}${REDACTED}`)
    .replace(EMAIL, REDACTED)
    .replace(COLON_RUN, redactIpv6)
    .replace(IPV4, (ip) => (isIpv4(ip) ? REDACTED : ip))
    .replace(OPAQUE_RUN, (r) => (UUID.test(r) ? r : REDACTED))
}

function redactValue(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return redactText(v)
  if (depth > 6 || v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redactValue(x, depth + 1)
  }
  return out
}

/** Structural subset of a Sentry event: the redactor needs no SDK types. */
export interface RedactableEvent {
  message?: string
  logentry?: { message?: string; params?: unknown }
  exception?: { values?: Array<{ type?: string; value?: string; [k: string]: unknown }> }
  request?: Record<string, unknown> & { url?: string }
  user?: unknown
  breadcrumbs?: unknown
  extra?: Record<string, unknown>
  contexts?: Record<string, unknown>
  tags?: Record<string, unknown>
  [k: string]: unknown
}

/** The `beforeSend` body. Mutates and returns the event. Never returns null, because errors are still wanted. */
export function redactEvent<T extends RedactableEvent>(event: T): T {
  if (event.request) {
    // Bodies, cookies and headers can hold credentials or page text. Keep only method and path.
    const { method, url } = event.request
    event.request = { ...(method ? { method } : {}), ...(typeof url === 'string' ? { url: redactUrl(url) } : {}) }
  }
  delete event.user
  event.breadcrumbs = []
  if (typeof event.message === 'string') event.message = redactText(event.message)
  if (event.logentry) {
    if (typeof event.logentry.message === 'string') event.logentry.message = redactText(event.logentry.message)
    delete event.logentry.params
  }
  for (const v of event.exception?.values ?? []) {
    if (typeof v.value === 'string') v.value = redactText(v.value)
  }
  if (event.extra) event.extra = redactValue(event.extra, 0) as Record<string, unknown>
  if (event.contexts) event.contexts = redactValue(event.contexts, 0) as Record<string, unknown>
  if (event.tags) event.tags = redactValue(event.tags, 0) as Record<string, unknown>
  return event
}
