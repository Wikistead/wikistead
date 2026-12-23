import { deflateSync } from 'node:zlib'

// Server-side renderer for the `plantuml` macro: sends the source to an operator-configured
// Kroki/PlantUML server and returns a PNG. The GPL engine runs out of process, and only this HTTP client ships.
// On failure the caller falls back to showing the source.
//
// Security: the endpoint comes from the environment, never from users. Redirects are refused (no hop to
// an internal host), no credentials are sent, and only raster output is accepted (no SVG/XSS).
// The route checks page-view access before calling.

export const MAX_RENDER_BYTES = 2 * 1024 * 1024
type Fetcher = (url: string) => Promise<Response>

// Dark palette via `skinparam`. The built-in `!theme`s keep a white canvas, which looks wrong in a dark UI.
// Colours follow the app's dark surface tokens.
const DARK = { bg: '#1E1E22', panel: '#2C2C31', border: '#55555C', fg: '#E6E6E6', line: '#C8C8C8' } as const
export const PLANTUML_DARK_SKINPARAM: readonly string[] = [
  `skinparam backgroundColor ${DARK.bg}`,
  `skinparam defaultFontColor ${DARK.fg}`,
  `skinparam ArrowColor ${DARK.line}`,
  `skinparam ArrowFontColor ${DARK.fg}`,
  `skinparam TitleFontColor ${DARK.fg}`,
  `skinparam NoteBackgroundColor ${DARK.panel}`,
  `skinparam NoteBorderColor ${DARK.border}`,
  `skinparam NoteFontColor ${DARK.fg}`,
  `skinparam ActorBorderColor ${DARK.line}`,
  `skinparam ActorFontColor ${DARK.fg}`,
  `skinparam ParticipantBackgroundColor ${DARK.panel}`,
  `skinparam ParticipantBorderColor ${DARK.border}`,
  `skinparam ParticipantFontColor ${DARK.fg}`,
  `skinparam SequenceLifeLineBorderColor ${DARK.border}`,
  `skinparam SequenceBoxBackgroundColor ${DARK.bg}`,
  // Boxed node types (class / component / rectangle / state / activity / usecase / object) share the palette.
  ...['Class', 'Component', 'Rectangle', 'State', 'Activity', 'Usecase', 'Object', 'Node', 'Package'].flatMap((k) => [
    `skinparam ${k}BackgroundColor ${DARK.panel}`,
    `skinparam ${k}BorderColor ${DARK.border}`,
    `skinparam ${k}FontColor ${DARK.fg}`,
  ]),
  `skinparam ClassAttributeFontColor ${DARK.fg}`,
]

// Insert the dark skinparam block right after the first `@start…` (or prepend it), unless the source
// already sets `!theme` or `skinparam` itself.
export function injectPlantumlTheme(source: string, skinparam: readonly string[] = PLANTUML_DARK_SKINPARAM): string {
  const lines = source.split('\n')
  const hasExplicit = lines.some((line) => {
    const t = line.trimStart()
    return /^!theme\b/i.test(t) || /^skinparam\b/i.test(t)
  })
  if (hasExplicit) return source
  const startIdx = lines.findIndex((l) => /^\s*@start\w*/i.test(l))
  if (startIdx >= 0) {
    lines.splice(startIdx + 1, 0, ...skinparam)
    return lines.join('\n')
  }
  return `${[...skinparam, source].join('\n')}`
}

async function defaultFetch(url: string, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { redirect: 'error', signal: ctrl.signal, headers: {} }) // no creds, no redirect following
  } finally {
    clearTimeout(timer)
  }
}

// Render `source` to PNG bytes, or null to fall back to the source. `endpoint` defaults to
// PLANTUML_RENDER_URL (a Kroki-compatible base). The source is deflated and base64url-encoded into the GET path.
export async function renderPlantuml(
  source: string,
  opts: { fetcher?: Fetcher; endpoint?: string; timeoutMs?: number; dark?: boolean } = {},
): Promise<Buffer | null> {
  const r = await renderPlantumlResult(source, opts)
  return r.kind === 'ok' ? r.png : null
}

// Callers distinguish "no endpoint configured" (show the source), "invalid diagram" (show an error like
// mermaid does) and a transient outage, which must not be reported as a syntax error.
export type PlantumlRenderResult =
  | { kind: 'ok'; png: Buffer }
  | { kind: 'unconfigured' } //  no PLANTUML_RENDER_URL → degrade to the source fence (not an error)
  | { kind: 'invalid' } //       the endpoint rejected the diagram (4xx) → the diagram itself is bad
  | { kind: 'unavailable' } //   timeout / network / 5xx / non-image / oversized → try again later

export async function renderPlantumlResult(
  source: string,
  opts: { fetcher?: Fetcher; endpoint?: string; timeoutMs?: number; dark?: boolean } = {},
): Promise<PlantumlRenderResult> {
  const base = (opts.endpoint ?? process.env.PLANTUML_RENDER_URL ?? '').replace(/\/+$/, '')
  if (!base) return { kind: 'unconfigured' } // operator opt-in not taken → degrade
  const themed = opts.dark ? injectPlantumlTheme(source) : source
  const encoded = deflateSync(Buffer.from(themed, 'utf8')).toString('base64url')
  const url = `${base}/plantuml/png/${encoded}`
  let res: Response
  try {
    res = await (opts.fetcher ?? ((u) => defaultFetch(u, opts.timeoutMs ?? 5000)))(url)
  } catch {
    return { kind: 'unavailable' } // endpoint down / timeout / redirect-blocked
  }
  // Kroki answers a broken diagram with 4xx, the only signal separating it from an outage.
  if (res.status >= 400 && res.status < 500) return { kind: 'invalid' }
  if (!res.ok) return { kind: 'unavailable' }
  if (!(res.headers.get('content-type') ?? '').startsWith('image/')) return { kind: 'unavailable' } // raster only (no XSS)
  const png = await readBoundedBytes(res, MAX_RENDER_BYTES)
  return png ? { kind: 'ok', png } : { kind: 'unavailable' } // oversized / unreadable body
}

// Read at most `maxBytes` of the body, or null if it is larger. content-length is only a first check:
// the body is streamed and aborted past the cap so a chunked or mislabelled response cannot exhaust memory.
async function readBoundedBytes(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) return null
  const reader = res.body?.getReader()
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : null
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return total > 0 ? Buffer.concat(chunks) : null
}
