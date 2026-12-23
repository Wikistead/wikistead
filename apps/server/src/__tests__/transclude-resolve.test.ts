// Transclusion with authz and cycle/depth limits (fake FGA and db). A non-viewer gets the placeholder and
// nothing is read. Unpublished or missing pages get the same placeholder and a viewer gets the content.
// Cycles and deep chains stop before recursing.
import { describe, it, expect } from 'vitest'
import { resolveTranscludeRef, transcludeStop, MAX_TRANSCLUDE_DEPTH } from '../transclude-resolve.js'

const fga = (viewable: boolean) => ({ check: async () => ({ allowed: viewable }) }) as never
// fake db: returns published_md for known pages, else empty.
function db(pages: Record<string, string | null>) {
  return { sql: async (_s: TemplateStringsArray, id: string) => (id in pages ? [{ published_md: pages[id] }] : []) } as never
}

describe('transcludeStop', () => {
  it('detects cycles and excessive depth', () => {
    expect(transcludeStop(['a', 'b'], 'a')).toBe('cycle')
    expect(transcludeStop(Array.from({ length: MAX_TRANSCLUDE_DEPTH }, (_, i) => `p${i}`), 'new')).toBe('depth')
    expect(transcludeStop(['a'], 'b')).toBeNull()
  })
})

describe('resolveTranscludeRef', () => {
  it('a non-viewer gets the denied placeholder and no content is read', async () => {
    let read = false
    const tracking = { sql: async () => { read = true; return [{ published_md: 'SECRET' }] } } as never
    const r = await resolveTranscludeRef({ db: tracking, fga: fga(false) }, { principal: 'user:u', refPageId: 'b' })
    expect(r).toEqual({ ok: false, reason: 'denied' })
    expect(read).toBe(false) // authz first: content is not read for a non-viewer
  })

  it('a viewer gets the published content', async () => {
    const r = await resolveTranscludeRef({ db: db({ b: '# B body' }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b' })
    expect(r).toEqual({ ok: true, content: '# B body' })
  })

  it('returns the same placeholder for unpublished, missing and unviewable pages', async () => {
    expect(await resolveTranscludeRef({ db: db({ b: null }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b' }))
      .toEqual({ ok: false, reason: 'denied' })
    expect(await resolveTranscludeRef({ db: db({}), fga: fga(true) }, { principal: 'user:u', refPageId: 'gone' }))
      .toEqual({ ok: false, reason: 'denied' })
  })

  it('stops on a cycle or depth limit before authz or reads', async () => {
    const r = await resolveTranscludeRef({ db: db({ b: 'x' }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b', chain: ['b'] })
    expect(r).toEqual({ ok: false, reason: 'cycle' })
  })
})

// A `pageId#slug` fragment extracts one section after the page view check.
describe('resolveTranscludeRef section fragments', () => {
  const doc = '# Intro\n\nintro body\n\n## Details\n\ndetail body\n\n# Other\n\nother body\n'

  it('returns only the requested section', async () => {
    const r = await resolveTranscludeRef({ db: db({ b: doc }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b#details' })
    expect(r).toEqual({ ok: true, content: '## Details\n\ndetail body' })
  })

  it('includes subsections up to the next same-level heading', async () => {
    const r = await resolveTranscludeRef({ db: db({ b: doc }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b#intro' })
    expect(r).toEqual({ ok: true, content: '# Intro\n\nintro body\n\n## Details\n\ndetail body' })
  })

  it('answers an unknown slug like a denied page', async () => {
    const r = await resolveTranscludeRef({ db: db({ b: doc }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b#no-such-section' })
    expect(r).toEqual({ ok: false, reason: 'denied' })
  })

  it('resolves a `#^id` block fragment without the marker', async () => {
    const bdoc = '# Intro\n\nintro body\n\ntarget paragraph ^myblk\n\n# Other\n'
    const r = await resolveTranscludeRef({ db: db({ b: bdoc }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b#^myblk' })
    expect(r).toEqual({ ok: true, content: 'target paragraph' })
  })

  it('answers an unknown `#^id` like a denied page', async () => {
    const r = await resolveTranscludeRef({ db: db({ b: doc }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b#^nope' })
    expect(r).toEqual({ ok: false, reason: 'denied' })
  })

  it('uses the bare page id for cycle and authz checks', async () => {
    // cycle: the chain has bare 'b', so a fragment ref to the same page is the same node.
    expect(await resolveTranscludeRef({ db: db({ b: doc }), fga: fga(true) }, { principal: 'user:u', refPageId: 'b#intro', chain: ['b'] }))
      .toEqual({ ok: false, reason: 'cycle' })
    // authz: a non-viewer of 'b' is denied even with a fragment, and nothing is read.
    let read = false
    const tracking = { sql: async () => { read = true; return [{ published_md: doc }] } } as never
    expect(await resolveTranscludeRef({ db: tracking, fga: fga(false) }, { principal: 'user:u', refPageId: 'b#intro' }))
      .toEqual({ ok: false, reason: 'denied' })
    expect(read).toBe(false)
  })
})
