// A legitimate clear (a loaded doc that deleted everything) and an empty flush from a doc that never
// loaded look alike by size, so these use real Yjs states.
import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import { isUnloadedEmptyFlush } from '../ydoc.js'

// A doc whose 'content' Y.Text holds `text`, encoded as a full state update.
function stateWith(text: string): Uint8Array {
  const doc = new Y.Doc()
  doc.getText('content').insert(0, text)
  return Y.encodeStateAsUpdate(doc)
}

// A writer that loaded `existingState` and then deleted everything.
function clearedFrom(existingState: Uint8Array): Uint8Array {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, existingState) // the writer loaded the existing content …
  const t = doc.getText('content')
  t.delete(0, t.length) // … then cleared it
  return Y.encodeStateAsUpdate(doc)
}

// A writer that never loaded anything (init race, empty-encode bug, new doc autosaving).
function freshEmpty(): Uint8Array {
  return Y.encodeStateAsUpdate(new Y.Doc())
}

describe('isUnloadedEmptyFlush', () => {
  const existing = stateWith('important page body')

  it('rejects an unloaded empty flush over a non-empty page', () => {
    expect(isUnloadedEmptyFlush(existing, freshEmpty())).toBe(true)
  })

  it('allows a clear from a doc that loaded the content', () => {
    expect(isUnloadedEmptyFlush(existing, clearedFrom(existing))).toBe(false)
  })

  it('allows an empty write over an already-empty page', () => {
    expect(isUnloadedEmptyFlush(stateWith(''), freshEmpty())).toBe(false)
  })

  it('allows a non-empty write', () => {
    expect(isUnloadedEmptyFlush(existing, stateWith('new body'))).toBe(false)
    // This holds even for a doc that never loaded the content. Only empty flushes are blocked.
    expect(isUnloadedEmptyFlush(existing, stateWith('unrelated fresh doc'))).toBe(false)
  })

  it('rejects an unloaded flush even when the fresh doc has its own deleted history', () => {
    const d = new Y.Doc(); const t = d.getText('content'); t.insert(0, 'x'); t.delete(0, 1)
    expect(isUnloadedEmptyFlush(existing, Y.encodeStateAsUpdate(d))).toBe(true)
  })
})
