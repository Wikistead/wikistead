// Load and store Y.Doc state in Postgres. All access goes through withTenant() so RLS applies.
// A cross-tenant write affects 0 rows.
import * as Y from 'yjs'
import { withTenant } from './db.js'

// Must match the API server's decodeYdocContent (both read the 'content' Y.Text).
function decodeContent(state: Uint8Array): string {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  return doc.getText('content').toString()
}

// Repeated restores leave deletion tombstones in pages.ydoc even with gc on. Compaction re-encodes
// a fresh doc from the current text. That changes client ids and clocks, so it is only safe while
// no client holds the doc. The caller runs it on cold load. Returns null unless the state is large
// and the re-encode is substantially smaller.
const COMPACT_MIN_BYTES = 128 * 1024
const COMPACT_SHRINK_RATIO = 0.75
export function compactIfBloated(state: Uint8Array): Uint8Array | null {
  if (state.length < COMPACT_MIN_BYTES) return null
  const src = new Y.Doc()
  let compacted: Uint8Array
  try {
    Y.applyUpdate(src, state)
    const text = src.getText('content').toString()
    const fresh = new Y.Doc()
    try {
      fresh.getText('content').insert(0, text)
      compacted = Y.encodeStateAsUpdate(fresh)
    } finally {
      fresh.destroy()
    }
  } finally {
    src.destroy()
  }
  return compacted.length <= state.length * COMPACT_SHRINK_RATIO ? compacted : null
}

export async function loadYdoc(tenantId: string, pageId: string): Promise<Uint8Array | null> {
  let result: Uint8Array | null = null
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx<[{ ydoc: Buffer | null }]>`
      SELECT ydoc FROM pages WHERE id = ${pageId}
    `
    if (row?.ydoc) result = new Uint8Array(row.ydoc)
    return undefined
  })
  return result
}

export interface StoreResult {
  stored: boolean
  // The write was refused as an empty flush over a non-empty page, and the row is unchanged.
  blocked?: boolean
}

// True when an empty `incomingState` comes from a writer that never loaded `existingState`.
// A writer that cleared the page carries deletes for the existing content, so the merge is empty
// and the clear is allowed. A writer that never loaded it has no such deletes, so the merge keeps
// the content, and storing it would wipe the page.
export function isUnloadedEmptyFlush(existingState: Uint8Array, incomingState: Uint8Array): boolean {
  if (decodeContent(incomingState) !== '') return false
  const merged = new Y.Doc()
  try {
    Y.applyUpdate(merged, existingState)
    if (merged.getText('content').toString() === '') return false
    Y.applyUpdate(merged, incomingState)
    return merged.getText('content').toString() !== ''
  } finally {
    merged.destroy()
  }
}

// A 0-row UPDATE means the page was deleted or there was a transient RLS/replication gap. The two
// cannot be told apart without bypassing RLS. Retry a bounded number of times with backoff and
// jitter. The write is idempotent and each retry uses the same captured state. A thrown DB error
// propagates instead of being retried.
const STORE_MAX_RETRIES = 3
// Base delay, doubled per retry. Read at call time so tests and operators can change it.
function storeBackoffMs(retry: number): number {
  const base = Number(process.env.YDOC_STORE_BACKOFF_MS ?? 500)
  const ceil = base * 2 ** (retry - 1) // retry 1→base, 2→2×, 3→4×
  return ceil / 2 + Math.random() * (ceil / 2) // jitter in [ceil/2, ceil]
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type WriteOutcome = 'stored' | 'blocked' | 'zero_row'

// One write attempt. 'blocked' is terminal, 'zero_row' is retried, a DB error throws.
async function attemptWrite(tenantId: string, pageId: string, state: Uint8Array, md: string): Promise<WriteOutcome> {
  return withTenant(tenantId, async (tx): Promise<WriteOutcome> => {
    // Only an empty state can wipe a page, so the extra read runs only then.
    if (md === '') {
      const [existing] = await tx<[{ ydoc: Buffer | null }]>`SELECT ydoc FROM pages WHERE id = ${pageId}`
      if (existing?.ydoc && existing.ydoc.length > 0 && isUnloadedEmptyFlush(new Uint8Array(existing.ydoc), state)) {
        console.error(
          `event=ydoc_empty_overwrite_blocked tenant=${tenantId} page=${pageId}` +
          ` reason=unloaded_empty_flush_over_nonempty — kept existing bytes (no data loss)`,
        )
        return 'blocked'
      }
    }
    const result = await tx`
      UPDATE pages
      SET ydoc = ${Buffer.from(state)}, updated_at = now(),
          has_unpublished_changes = (published_md IS DISTINCT FROM ${md})
      WHERE id = ${pageId}
    `
    return result.count === 0 ? 'zero_row' : 'stored'
  })
}

// Autosave the draft (pages.ydoc). Revisions and search indexing happen only on publish, so drafts
// are never indexed. has_unpublished_changes compares the draft with published_md, so a store that
// fires right after publishing does not raise the badge again.
export async function storeYdoc(
  tenantId: string,
  pageId: string,
  state: Uint8Array,
  _createdBy?: string,
): Promise<StoreResult> {
  const md = decodeContent(state)
  for (let attempt = 0; attempt <= STORE_MAX_RETRIES; attempt++) {
    if (attempt > 0) await delay(storeBackoffMs(attempt))
    const outcome = await attemptWrite(tenantId, pageId, state, md)
    if (outcome === 'stored') return { stored: true }
    if (outcome === 'blocked') return { stored: false, blocked: true }
  }
  // The caller disconnects the client so its edits are not lost without notice.
  console.error(
    `event=ydoc_store_0row_exhausted tenant=${tenantId} page=${pageId} attempts=${STORE_MAX_RETRIES + 1}` +
    ` reason=page_deleted_or_rls_mismatch — edits not persisted (retries exhausted); client will be disconnected`,
  )
  return { stored: false }
}
