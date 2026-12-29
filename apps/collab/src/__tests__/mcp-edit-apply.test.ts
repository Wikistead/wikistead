// planBodyEdit turns append/replace_section into one Y.Text edit. The tests apply the plan to the string
// as the collab handler does and check the resulting markdown.
import { describe, it, expect } from 'vitest'
import { planBodyEdit, EditApplyError, parseMcpEditRequest, type EditOp } from '../mcp-edit-apply.js'

const apply = (text: string, op: EditOp) => {
  const p = planBodyEdit(text, op)
  expect(p.from).toBeGreaterThanOrEqual(0)
  expect(p.from + p.deleteCount).toBeLessThanOrEqual(text.length)
  return text.slice(0, p.from) + p.insert + text.slice(p.from + p.deleteCount)
}

describe('the time to plan an edit grows with the length of the text', () => {
  const text = (n: number) => `# S\n\na${' '.repeat(n)}b\n`
  const ops: Record<string, (s: string) => unknown> = {
    'appending to it': (s) => planBodyEdit(s, { op: 'append', content: 'x' }),
    'a new section': (s) => planBodyEdit('# S\n\nx', { op: 'replace_section', heading: 'S', content: s }),
  }
  // Compares two lengths with each other: about 4 when time grows with length, 16 with its square.
  it.each(Object.entries(ops))('%s', (_name, run) => {
    const best = (s: string) => Math.min(...Array.from({ length: 5 }, () => { const t = performance.now(); run(s); return performance.now() - t }))
    best(text(5_000))
    expect(best(text(20_000)) / Math.max(best(text(5_000)), 1)).toBeLessThan(9)
  }, 60_000)
})

describe('planBodyEdit appending', () => {
  it('appends a block separated by a blank line', () => {
    expect(apply('# Title\n\nHello', { op: 'append', content: 'A new paragraph.' }))
      .toBe('# Title\n\nHello\n\nA new paragraph.')
  })
  it('into an empty doc inserts the content with no leading newlines', () => {
    expect(apply('', { op: 'append', content: '# First\n\nbody' })).toBe('# First\n\nbody')
  })
  it('collapses trailing whitespace so it never accumulates blank lines', () => {
    expect(apply('body\n\n\n', { op: 'append', content: 'more' })).toBe('body\n\nmore')
  })
  it('rejects empty content', () => {
    expect(() => planBodyEdit('x', { op: 'append', content: '   ' })).toThrow(EditApplyError)
  })
})

describe('planBodyEdit replacing a section', () => {
  const doc = [
    '# Top',
    '',
    'intro',
    '',
    '## Getting Started',
    '',
    'old body',
    '',
    '### Sub',
    '',
    'sub body',
    '',
    '## Next',
    '',
    'next body',
  ].join('\n')

  it('replaces a section up to the next heading of the same level', () => {
    const out = apply(doc, { op: 'replace_section', heading: 'Getting Started', content: '## Getting Started\n\nfresh body' })
    expect(out).toContain('## Getting Started\n\nfresh body')
    expect(out).not.toContain('old body')
    expect(out).not.toContain('### Sub') // the sub-section was part of Getting Started
    expect(out).toContain('## Next\n\nnext body') // the next section is untouched
    expect(out).toContain('# Top\n\nintro') // content above is untouched
  })

  it('replaces the last section through to the end', () => {
    const out = apply(doc, { op: 'replace_section', heading: 'Next', content: '## Next\n\nrewritten' })
    expect(out).toContain('## Next\n\nrewritten')
    expect(out).not.toContain('next body')
    expect(out.endsWith('rewritten')).toBe(true)
  })

  it('matches the heading case-insensitively and whitespace-normalised', () => {
    const out = apply(doc, { op: 'replace_section', heading: '  getting   started ', content: '## Getting Started\n\nx' })
    expect(out).toContain('## Getting Started\n\nx')
    expect(out).not.toContain('old body')
  })

  it('does not fuse into the following heading (keeps a blank line before the next section)', () => {
    const out = apply(doc, { op: 'replace_section', heading: 'Getting Started', content: '## Getting Started\n\nfresh' })
    expect(out).toContain('fresh\n\n## Next')
  })

  it('throws EditApplyError when the heading is not found', () => {
    expect(() => planBodyEdit(doc, { op: 'replace_section', heading: 'Nonexistent', content: 'x' })).toThrow(/section not found/)
  })

  it('rejects empty heading or content', () => {
    expect(() => planBodyEdit(doc, { op: 'replace_section', heading: '', content: 'x' })).toThrow(EditApplyError)
    expect(() => planBodyEdit(doc, { op: 'replace_section', heading: 'Top', content: '  ' })).toThrow(EditApplyError)
  })

})

describe('how planBodyEdit picks the section', () => {
  const twice = '# Top\n\n## Notes\n\nfirst\n\n## Notes\n\nsecond\n'
  it('refuses an ambiguous heading with the match count until occurrence picks one', () => {
    expect(() => planBodyEdit(twice, { op: 'replace_section', heading: 'notes', content: 'x' })).toThrow(/^2 sections have the heading "notes"/)
    const out = apply(twice, { op: 'replace_section', heading: 'notes', occurrence: 2, content: '## Notes\n\nnew' })
    expect(out).toBe('# Top\n\n## Notes\n\nfirst\n\n## Notes\n\nnew')
    expect(() => planBodyEdit(twice, { op: 'replace_section', heading: 'notes', occurrence: 3, content: 'x' })).toThrow(/between 1 and 2/)
  })

  it('a # line inside a code fence is neither a heading nor the end of a section', () => {
    const doc = '## Setup\n\n```sh\n# Notes\nrun\n```\n\ntail\n\n## Notes\n\nreal\n'
    expect(apply(doc, { op: 'replace_section', heading: 'Notes', content: '## Notes\n\nnew' })).toBe(doc.replace('real\n', 'new'))
    expect(apply(doc, { op: 'replace_section', heading: 'Setup', content: '## Setup\n\nnew' })).toBe('## Setup\n\nnew\n\n## Notes\n\nreal\n')
  })

  it('a section inside a ::: block stops before the fence that closes the block', () => {
    const doc = ':::note\n## Inside\n\nold\n:::\n\nafter\n'
    expect(apply(doc, { op: 'replace_section', heading: 'Inside', content: '## Inside\n\nnew' })).toBe(':::note\n## Inside\n\nnew\n\n:::\n\nafter\n')
  })

  it('a heading inside a nested ::: block does not end the section around it', () => {
    const doc = '## Outer\n\n:::note\n# Loud\n:::\n\ntail\n\n## Next\n'
    expect(apply(doc, { op: 'replace_section', heading: 'Outer', content: '## Outer\n\nnew' })).toBe('## Outer\n\nnew\n\n## Next\n')
  })

  it('a ::: line shown inside a code fence opens no block', () => {
    const doc = '## A\n\n```md\n:::note\n```\n\n## B\n\nb\n'
    expect(apply(doc, { op: 'replace_section', heading: 'A', content: '## A\n\nnew' })).toBe('## A\n\nnew\n\n## B\n\nb\n')
  })
})

describe('planBodyEdit restoring a draft (undo only)', () => {
  it('replaces the whole document', () => {
    expect(apply('# Old\n\nstuff', { op: 'restore_draft', content: '# New\n\nfresh' })).toBe('# New\n\nfresh')
  })
  it('accepts empty content, restoring a blank draft', () => {
    expect(apply('# Something', { op: 'restore_draft', content: '' })).toBe('')
  })
  it('accepts whitespace-only content', () => {
    expect(apply('x', { op: 'restore_draft', content: '   ' })).toBe('   ')
  })
})

describe('parseMcpEditRequest', () => {
  const base = { reqId: 'r1', tenant: 't1', user: 'user:alice', op: 'append', content: 'hi', sizeCap: 1000 }
  const raw = (o: object) => JSON.stringify({ ...base, ...o })

  it('parses a valid append request', () => {
    expect(parseMcpEditRequest(raw({}))).toEqual({ reqId: 'r1', tenant: 't1', user: 'user:alice', op: { op: 'append', content: 'hi' }, sizeCap: 1000 })
  })
  it('parses a valid replace_section request with its heading', () => {
    const r = parseMcpEditRequest(raw({ op: 'replace_section', heading: 'Intro' }))
    expect(r.op).toEqual({ op: 'replace_section', heading: 'Intro', content: 'hi' })
  })
  it('carries occurrence, and refuses one that is not a whole number from 1', () => {
    expect(parseMcpEditRequest(raw({ op: 'replace_section', heading: 'Intro', occurrence: 2 })).op).toMatchObject({ occurrence: 2 })
    for (const occurrence of [0, 1.5, '2']) expect(() => parseMcpEditRequest(raw({ op: 'replace_section', heading: 'Intro', occurrence }))).toThrow(/whole number/)
  })
  it('rejects a replace_section with no heading', () => {
    expect(() => parseMcpEditRequest(raw({ op: 'replace_section' }))).toThrow(/heading is required/)
  })
  it('rejects an unknown op', () => {
    expect(() => parseMcpEditRequest(raw({ op: 'delete_everything' }))).toThrow(/unknown op/)
  })
  it('parses a valid restore_draft request (no heading needed)', () => {
    const r = parseMcpEditRequest(raw({ op: 'restore_draft', content: 'old body' }))
    expect(r.op).toEqual({ op: 'restore_draft', content: 'old body' })
  })
  it('restore_draft accepts empty content', () => {
    const r = parseMcpEditRequest(raw({ op: 'restore_draft', content: '' }))
    expect(r.op).toEqual({ op: 'restore_draft', content: '' })
  })
  it('rejects a principal other than user:<sub>', () => {
    expect(() => parseMcpEditRequest(raw({ user: 'share_link:x' }))).toThrow(/missing user/)
  })
  it('refuses content longer than sizeCap', () => {
    expect(() => parseMcpEditRequest(raw({ content: 'x'.repeat(11), sizeCap: 10 }))).toThrow(/exceeds size limit/)
  })
  it('rejects malformed JSON and missing fields', () => {
    expect(() => parseMcpEditRequest('not json')).toThrow(/malformed/)
    expect(() => parseMcpEditRequest(raw({ reqId: '' }))).toThrow(/missing reqId/)
    expect(() => parseMcpEditRequest(raw({ tenant: '' }))).toThrow(/missing tenant/)
  })
})

describe('planBodyEdit on H1 sections', () => {
  const doc = ['# Top', '', 'intro', '', '## Getting Started', '', 'old body', '', '### Sub', '', 'sub body', '', '## Next', '', 'next body'].join('\n')
  const apply = (text: string, op: EditOp) => { const p = planBodyEdit(text, op); return text.slice(0, p.from) + p.insert + text.slice(p.from + p.deleteCount) }
  it('an H1 section includes every lower-level heading up to the next H1', () => {
    // A section owns its sub-headings. To keep them, target them individually.
    const out = apply(doc, { op: 'replace_section', heading: 'Top', content: '# Top\n\nnew intro' })
    expect(out).toBe('# Top\n\nnew intro')
  })
})
