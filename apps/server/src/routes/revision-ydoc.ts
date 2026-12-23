import { randomUUID } from 'node:crypto'
import type { StorageDriver } from '../storage/index.js'

// New revisions store their Y.Doc bytes in object storage and keep only a key
// (revisions.ydoc_key). Older rows keep the bytes inline. Both paths live here.

// Storage key for a revision blob. Only the tenant prefix and uniqueness matter: GC compares
// against the set of live keys, so the suffix is random, unrelated to the revision id.
export function revisionYdocKey(tenantId: string): string {
  return `revisions/${tenantId}/${randomUUID()}`
}

// Write the blob first, and the caller stores the returned key only after this resolves. A failed
// put throws, so the worst case is an orphan blob for GC, never a key without a blob.
export async function storeRevisionYdoc(storage: StorageDriver, tenantId: string, bytes: Uint8Array): Promise<string> {
  const key = revisionYdocKey(tenantId)
  await storage.putObject(key, bytes, 'application/octet-stream')
  return key
}

// Read from storage when ydoc_key is set, else from the inline column. A key whose object is
// missing throws. getObject does no authorization, so the caller must already have checked
// access to the revision's page.
export async function readRevisionYdoc(
  storage: StorageDriver,
  row: { ydoc: Buffer | null; ydoc_key: string | null },
): Promise<Uint8Array> {
  if (row.ydoc_key) {
    try {
      return await storage.getObject(row.ydoc_key)
    } catch (e) {
      throw Object.assign(new Error(`revision blob missing for key ${row.ydoc_key}`), {
        statusCode: 500, code: 'revision_blob_missing', cause: e,
      })
    }
  }
  if (row.ydoc) return new Uint8Array(row.ydoc)
  throw Object.assign(new Error('revision row has neither ydoc nor ydoc_key'), { statusCode: 500, code: 'revision_no_bytes' })
}
