// The ops that add text around a heading and the one that sets tags. Each is one delete plus one insert, so
// another person's cursor and typing survive it.
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { parseMcpEditRequest, planBodyEdit, type EditOp } from '../mcp-edit-apply.js'

const apply = (text: string, op: EditOp) => {
  const p = planBodyEdit(text, op)
  return text.slice(0, p.from) + p.insert + text.slice(p.from + p.deleteCount)
}
const doc = '# Top\n\nintro\n\n## A\n\na\n\n### A.1\n\nsub\n\n## B\n\nb\n'

describe('insert_before / insert_after', () => {
  it('inserts before the heading or after its section, deleting nothing', () => {
    expect(apply(doc, { op: 'insert_before', heading: 'A', content: 'NEW\n' })).toBe(doc.replace('## A\n', 'NEW\n\n## A\n'))
    expect(apply(doc, { op: 'insert_after', heading: 'A', content: 'NEW' })).toBe(doc.replace('## B', 'NEW\n\n## B'))
    for (const op of ['insert_before', 'insert_after'] as const) {
      expect(planBodyEdit(doc, { op, heading: 'A', content: 'NEW' }).deleteCount).toBe(0)
    }
  })

  it('keeps the new block a paragraph of its own when no blank line separates the text around it', () => {
    expect(apply('intro\n## A\na', { op: 'insert_before', heading: 'A', content: 'NEW' })).toBe('intro\n\nNEW\n\n## A\na')
    expect(apply('## A\na', { op: 'insert_after', heading: 'A', content: 'NEW' })).toBe('## A\na\n\nNEW')
    expect(apply('## A', { op: 'insert_before', heading: 'A', content: 'NEW' })).toBe('NEW\n\n## A')
  })

  it('stays inside the block that holds the heading', () => {
    const boxed = ':::note\n## In\n\nx\n:::\n\nafter\n'
    expect(apply(boxed, { op: 'insert_after', heading: 'In', content: 'NEW' })).toBe(':::note\n## In\n\nx\n\nNEW\n\n:::\n\nafter\n')
  })

  it('asks which one when the heading is ambiguous', () => {
    expect(() => planBodyEdit('## A\n\n## A\n', { op: 'insert_after', heading: 'A', content: 'x' })).toThrow(/^2 sections have the heading "A"/)
  })
})

describe('set_tags', () => {
  const tags = (text: string, ...t: string[]) => apply(text, { op: 'set_tags', tags: t })

  it('replaces the tags entry in each shape it is written in, and nothing else', () => {
    const rest = 'title:   "Odd  spacing"   # keep\n'
    const tail = 'other: [tags, x]\n---\n\n# Body\ntags: not me\n'
    for (const entry of ['tags: [a, b]', 'tags: a', 'tags:\n  - a\n  - b', 'tags:\n- a\n- b', 'tags: [a,\n  b]', 'tags: [\na]'.replace('\na', '\n a'), 'tags:']) {
      expect(tags(`---\n${rest}${entry}\n${tail}`, 'x', 'y z'), entry).toBe(`---\n${rest}tags: [x, y z]\n${tail}`)
    }
  })

  it('adds an entry to a block without one, and a block to a page without one', () => {
    expect(tags('---\ntitle: T\n---\nbody', 'x')).toBe('---\ntags: [x]\ntitle: T\n---\nbody')
    expect(tags('# Body', 'x')).toBe('---\ntags: [x]\n---\n\n# Body')
    expect(tags('', 'x')).toBe('---\ntags: [x]\n---\n')
  })

  it('keeps the line endings of the block, and quotes what YAML would read as something else', () => {
    expect(tags('---\r\ntags: [a]\r\nk: v\r\n---\r\nb', 'c#', 'x: y')).toBe('---\r\ntags: ["c#", "x: y"]\r\nk: v\r\n---\r\nb')
  })

  it('without tags empties the entry, and leaves a page that has none alone', () => {
    expect(tags('---\ntags: [a]\n---\n')).toBe('---\ntags: []\n---\n')
    expect(tags('---\nk: v\n---\n')).toBe('---\nk: v\n---\n')
    expect(tags('# Body')).toBe('# Body')
  })
})

describe('every heading op and set_tags are one delete and one insert', () => {
  const marked = `---\nk: v\ntags: [old]\n---\n\n${doc}`
  const ops: EditOp[] = [
    { op: 'replace_section', heading: 'A', content: '## A\n\nnew' },
    { op: 'insert_before', heading: 'A', content: 'NEW' },
    { op: 'insert_after', heading: 'A', content: 'NEW' },
    { op: 'set_tags', tags: ['new', 'tags'] },
  ]
  it.each(ops)('$op keeps the cursors before and after it, and typing that happens meanwhile', (op) => {
    const [here, there] = [new Y.Doc(), new Y.Doc()]
    here.getText('content').insert(0, marked)
    Y.applyUpdate(there, Y.encodeStateAsUpdate(here))
    const other = there.getText('content')
    const at = (needle: string) => Y.createRelativePositionFromTypeIndex(other, marked.indexOf(needle))
    const cursors = { 'intro': at('intro'), '## B': at('## B') }
    other.insert(other.length, 'typed meanwhile') // not synced yet

    let changes: unknown[] = []
    here.getText('content').observe((e) => { changes = e.changes.delta })
    here.transact(() => {
      const p = planBodyEdit(marked, op)
      if (p.deleteCount) here.getText('content').delete(p.from, p.deleteCount)
      if (p.insert) here.getText('content').insert(p.from, p.insert)
    })
    expect(changes.filter((c) => 'insert' in (c as object)).length).toBe(1)
    expect(changes.filter((c) => 'delete' in (c as object)).length).toBeLessThanOrEqual(1)

    Y.applyUpdate(there, Y.encodeStateAsUpdate(here))
    const text = other.toString()
    for (const [needle, pos] of Object.entries(cursors)) {
      expect(text.slice(Y.createAbsolutePositionFromRelativePosition(pos, there)!.index).startsWith(needle), needle).toBe(true)
    }
    expect(text.endsWith('typed meanwhile')).toBe(true)
  })
})

describe('the wire', () => {
  const raw = (o: object) => JSON.stringify({ reqId: 'r', tenant: 't', user: 'user:a', content: '', sizeCap: 100, ...o })
  it('needs a heading for the insert ops and a list of strings for set_tags', () => {
    expect(() => parseMcpEditRequest(raw({ op: 'insert_after', content: 'x' }))).toThrow('heading is required for insert_after')
    expect(parseMcpEditRequest(raw({ op: 'insert_before', heading: 'A', content: 'x', occurrence: 2 })).op).toEqual({ op: 'insert_before', heading: 'A', content: 'x', occurrence: 2 })
    expect(parseMcpEditRequest(raw({ op: 'set_tags', tags: ['a'] })).op).toEqual({ op: 'set_tags', tags: ['a'] })
    for (const tags of [undefined, 'a', [1]]) expect(() => parseMcpEditRequest(raw({ op: 'set_tags', tags }))).toThrow('tags are required')
    expect(() => parseMcpEditRequest(raw({ op: 'set_tags', tags: ['x'.repeat(101)] }))).toThrow('size limit')
  })
})
