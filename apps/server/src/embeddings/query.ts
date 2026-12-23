// Query side of hybrid search: one embedder call per distinct query, cached for 60 s, with a 200 ms
// budget. A slow or missing embedder falls back to keyword-only search.
import { getEmbedder } from './embedder.js'

const QUERY_BUDGET_MS = 200
const TTL_MS = 60_000
const MAX_ENTRIES = 1000
const cache = new Map<string, { at: number; v: number[] }>()

/** The query's vector, or undefined when there is no embedder or it timed out. */
export async function embedQueryOrSkip(q: string): Promise<number[] | undefined> {
  const embedder = getEmbedder()
  if (!embedder) return undefined
  const key = `${embedder.model}\n${q}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at <= TTL_MS) return hit.v
  try {
    const [v] = await embedder.embed([q], 'query', { timeoutMs: QUERY_BUDGET_MS })
    if (!v) return undefined
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!)
    cache.set(key, { at: Date.now(), v })
    return v
  } catch {
    return undefined
  }
}

export function clearQueryCacheForTests(): void { cache.clear() }
