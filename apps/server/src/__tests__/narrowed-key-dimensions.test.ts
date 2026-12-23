import { describe, it, expect } from 'vitest'
import { isNarrowedKey } from '@wikistead/hooks'

// A key is narrowed if any dimension (capabilities or spaces) confines it: a space-only key treated as
// un-narrowed could mint a collab token with the owner's full access. An empty list means nothing.
describe('a key is narrowed if it is narrowed in any dimension', () => {
  it('is false only when nothing confines it', () => {
    expect(isNarrowedKey({}), 'a plain key').toBe(false)
    expect(isNarrowedKey({ capabilities: null, spaces: null }), 'nulls are not confinement').toBe(false)
  })

  it('is true for capabilities', () => {
    expect(isNarrowedKey({ capabilities: ['view'] })).toBe(true)
    expect(isNarrowedKey({ capabilities: [] }), 'narrowed to nothing is still narrowed').toBe(true)
  })

  it('is true for spaces', () => {
    expect(isNarrowedKey({ spaces: new Set(['s1']) })).toBe(true)
    expect(isNarrowedKey({ spaces: new Set<string>() }), 'confined to no space is still confined').toBe(true)
    expect(isNarrowedKey({ spaces: [] }), 'and a list reads the same as a set').toBe(true)
  })

  it('is true when both confine it', () => {
    expect(isNarrowedKey({ capabilities: ['view'], spaces: new Set(['s1']) })).toBe(true)
  })
})
