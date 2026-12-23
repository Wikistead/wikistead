import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import { compactIfBloated } from '../ydoc.js'

const contentOf = (state: Uint8Array): string => {
  const d = new Y.Doc()
  Y.applyUpdate(d, state)
  const s = d.getText('content').toString()
  d.destroy()
  return s
}

// A doc whose 'content' was cleared and rewritten `cycles` times, leaving `final`. Built with gc:false
// so the delete structure accumulates. With gc the pattern coalesces back to roughly content size.
function bloated(base: string, cycles: number): { state: Uint8Array; final: string } {
  const doc = new Y.Doc({ gc: false })
  const t = doc.getText('content')
  let final = base
  t.insert(0, base)
  for (let i = 0; i < cycles; i++) {
    t.delete(0, t.length)
    final = `${base} rev${i}`
    t.insert(0, final)
  }
  const state = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return { state, final }
}

describe('compactIfBloated', () => {
  it('re-encodes a bloated doc smaller with the content preserved', () => {
    const { state, final } = bloated('X'.repeat(2000), 200) // ~200 tombstoned 2KB revisions (gc:false)
    expect(state.length).toBeGreaterThan(128 * 1024) // over the compaction floor
    const compacted = compactIfBloated(state)
    expect(compacted).not.toBeNull()
    expect(compacted!.length).toBeLessThan(state.length) // tombstones dropped
    expect(contentOf(compacted!)).toBe(final) // round-trip: the live text is identical
  })

  it('leaves a small doc as-is', () => {
    const doc = new Y.Doc()
    doc.getText('content').insert(0, 'a short page body')
    const state = Y.encodeStateAsUpdate(doc)
    doc.destroy()
    expect(state.length).toBeLessThan(128 * 1024)
    expect(compactIfBloated(state)).toBeNull() // below floor → not compacted
  })

  it('leaves a large doc with few tombstones as-is', () => {
    const doc = new Y.Doc()
    doc.getText('content').insert(0, 'Z'.repeat(200 * 1024)) // large content, no delete history
    const state = Y.encodeStateAsUpdate(doc)
    doc.destroy()
    expect(state.length).toBeGreaterThan(128 * 1024)
    expect(compactIfBloated(state)).toBeNull() // nothing to reclaim
  })
})
