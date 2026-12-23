import * as Y from 'yjs'

// Decode the markdown body from a persisted Y.Doc binary (the canonical 'content'
// Y.Text). null/never-edited → ''. Kept out of routes/pages.ts so a CLI script can import it without dragging in the whole route module's
// import graph (FGA client, storage driver, search driver, etc.).
export function decodeYdocContent(buf: Buffer | Uint8Array | null): string {
  if (!buf) return ''
  const doc = new Y.Doc()
  Y.applyUpdate(doc, buf instanceof Uint8Array ? buf : new Uint8Array(buf))
  return doc.getText('content').toString()
}
