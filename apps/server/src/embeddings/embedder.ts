// The page embedder. `EMBEDDINGS_URL` points at an OpenAI-compatible `/v1/embeddings` endpoint
// (text-embeddings-inference serving `intfloat/multilingual-e5-small` by default). Unset turns the
// feature off. The URL is operator configuration on a private network, so it bypasses the tenant-URL
// SSRF guard. e5 models need a `passage: ` or `query: ` prefix, added here.

export type EmbedKind = 'passage' | 'query'

export interface Embedder {
  /** Recorded beside every stored vector. A different model is what forces a re-embed. */
  readonly model: string
  readonly dimensions: number
  embed(texts: string[], kind: EmbedKind, opts?: { timeoutMs?: number }): Promise<number[][]>
}

export class EmbedderUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EmbedderUnavailableError'
  }
}

export const DEFAULT_EMBEDDINGS_MODEL = 'intfloat/multilingual-e5-small'
export const DEFAULT_EMBEDDINGS_DIMENSIONS = 384
const DEFAULT_TIMEOUT_MS = 30_000

function endpointOf(raw: string): string {
  const base = raw.replace(/\/+$/, '')
  return base.endsWith('/embeddings') ? base : `${base}/v1/embeddings`
}

export class HttpEmbedder implements Embedder {
  readonly model: string
  readonly dimensions: number
  private readonly endpoint: string
  private readonly apiKey: string | undefined

  constructor(opts: { url: string; model?: string; dimensions?: number; apiKey?: string }) {
    this.endpoint = endpointOf(opts.url)
    this.model = opts.model || DEFAULT_EMBEDDINGS_MODEL
    this.dimensions = opts.dimensions ?? DEFAULT_EMBEDDINGS_DIMENSIONS
    this.apiKey = opts.apiKey || undefined
  }

  async embed(texts: string[], kind: EmbedKind, opts: { timeoutMs?: number } = {}): Promise<number[][]> {
    if (texts.length === 0) return []
    const input = texts.map((t) => `${kind}: ${t}`)
    let res: Response
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
        body: JSON.stringify({ model: this.model, input }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      })
    } catch (err) {
      throw new EmbedderUnavailableError(`embedder unreachable: ${(err as Error).name}`)
    }
    if (!res.ok) throw new EmbedderUnavailableError(`embedder answered ${res.status}`)
    const body = (await res.json()) as { data?: { embedding?: unknown; index?: number }[] }
    const rows = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    if (rows.length !== texts.length) throw new EmbedderUnavailableError('embedder returned the wrong number of vectors')
    return rows.map((r) => {
      const v = r.embedding
      // The index has fixed `dimensions`, so a vector of another length would be rejected.
      if (!Array.isArray(v) || v.length !== this.dimensions || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) {
        throw new EmbedderUnavailableError('embedder returned a vector of the wrong shape')
      }
      return v as number[]
    })
  }
}

let configured: Embedder | null | undefined
let override: Embedder | null | undefined

/** The deployment's embedder, or null when `EMBEDDINGS_URL` is unset (feature off). */
export function getEmbedder(): Embedder | null {
  if (override !== undefined) return override
  if (configured === undefined) {
    const url = process.env.EMBEDDINGS_URL?.trim()
    const dims = Number(process.env.EMBEDDINGS_DIMENSIONS)
    configured = url
      ? new HttpEmbedder({
          url,
          model: process.env.EMBEDDINGS_MODEL?.trim() || DEFAULT_EMBEDDINGS_MODEL,
          dimensions: Number.isInteger(dims) && dims > 0 ? dims : DEFAULT_EMBEDDINGS_DIMENSIONS,
          apiKey: process.env.EMBEDDINGS_API_KEY,
        })
      : null
  }
  return configured
}

/** Tests: install a stub behind the same interface (`null` = feature off, `undefined` = back to the env). */
export function setEmbedderForTests(e: Embedder | null | undefined): void {
  override = e
}
