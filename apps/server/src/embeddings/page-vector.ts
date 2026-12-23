// Attaches a page's vector to the search document the outbox is about to write. A stored vector is
// reused when model and text are unchanged, so permission-only reindexes never wait on the embedder.
// Only published content is embedded. Unpublished pages get `_vectors.page = null` and never appear
// in `/similar`.
import type { SearchDoc } from '@wikistead/types'
import { withTenantTx } from '../db/index.js'
import { getEmbedder, EmbedderUnavailableError } from './embedder.js'
import { contentHash, decodeVector, encodeVector, passageText } from './passage.js'

export const PAGE_EMBEDDER = 'page'

export type VectorDoc = SearchDoc & { _vectors?: Record<string, number[] | null> }

interface Row { title: string; published_md: string | null; published_at: Date | null; model: string | null; content_hash: string | null; vector: Uint8Array | null }

/**
 * Returns the document to index and whether its vector is still pending (only when the embedder
 * failed). The caller indexes the document anyway and leaves the outbox row for retry.
 */
export async function withPageVector(doc: SearchDoc): Promise<{ doc: VectorDoc; pending: boolean }> {
  const embedder = getEmbedder()
  if (!embedder) return { doc, pending: false } // feature off: no `_vectors`

  const row = (await withTenantTx(doc.tenantId, async (tx) => {
    const [r] = await tx<Row[]>`
      SELECT p.title, p.published_md, p.published_at, e.model, e.content_hash, e.vector
      FROM pages p LEFT JOIN page_embeddings e ON e.tenant_id = p.tenant_id AND e.page_id = p.id
      WHERE p.id = ${doc.id}`
    return r ?? null
  })) as Row | null

  const md = row?.published_md ?? ''
  if (!row || !row.published_at || !md.trim()) return { doc: { ...doc, _vectors: { [PAGE_EMBEDDER]: null } }, pending: false }

  const text = passageText(row.title, md)
  const hash = contentHash(embedder.model, text)
  if (row.vector && row.model === embedder.model && row.content_hash === hash) {
    return { doc: { ...doc, _vectors: { [PAGE_EMBEDDER]: decodeVector(row.vector) } }, pending: false }
  }

  let vector: number[]
  try {
    ;[vector] = (await embedder.embed([text], 'passage')) as [number[]]
  } catch (err) {
    if (!(err instanceof EmbedderUnavailableError)) throw err
    // Keep the last good vector if there is one (a stale neighbour list beats none). Otherwise index without one.
    const prior = row.vector && row.model === embedder.model ? decodeVector(row.vector) : null
    return { doc: { ...doc, _vectors: { [PAGE_EMBEDDER]: prior } }, pending: true }
  }
  await withTenantTx(doc.tenantId, async (tx) => {
    await tx`
      INSERT INTO page_embeddings (tenant_id, page_id, model, content_hash, vector, updated_at)
      VALUES (${doc.tenantId}, ${doc.id}, ${embedder.model}, ${hash}, ${encodeVector(vector)}, now())
      ON CONFLICT (tenant_id, page_id) DO UPDATE
        SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, vector = EXCLUDED.vector, updated_at = now()`
  })
  return { doc: { ...doc, _vectors: { [PAGE_EMBEDDER]: vector } }, pending: false }
}
