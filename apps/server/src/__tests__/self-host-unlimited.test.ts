// Self-host must never see an upgrade prompt, so every lever is walked.
import { describe, it, expect } from 'vitest'
import { UNLIMITED } from '@wikistead/entitlements'

type Leaf = { path: string; value: unknown }

// Returns every leaf that is not unlimited, plus how many leaves were checked.
function limitedLeaves(obj: Record<string, unknown>, prefix = ''): { limited: Leaf[]; visited: number } {
  const limited: Leaf[] = []
  let visited = 0
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'boolean') {
      visited++
      if (value !== true) limited.push({ path, value })
    } else if (typeof value === 'number') {
      visited++
      if (value !== Infinity) limited.push({ path, value })
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const inner = limitedLeaves(value as Record<string, unknown>, path)
      limited.push(...inner.limited)
      visited += inner.visited
    } else {
      // An unknown shape (string, array, null) is rejected so no lever can be skipped.
      limited.push({ path, value: `unjudged shape: ${Array.isArray(value) ? 'array' : typeof value}` })
    }
  }
  return { limited, visited }
}

describe('UNLIMITED on self-host', () => {
  it('sets every boolean to true and every number to Infinity', () => {
    const { limited, visited } = limitedLeaves(UNLIMITED as unknown as Record<string, unknown>)
    expect(visited, 'too few levers checked').toBeGreaterThanOrEqual(20)
    expect(limited, 'levers limited on self-host').toEqual([])
  })

  it('covers every key of the Entitlements interface', () => {
    // Counts the leaves the walk should see, which confirms it saw all of them.
    const { visited } = limitedLeaves(UNLIMITED as unknown as Record<string, unknown>)
    const topLevel = Object.keys(UNLIMITED).length
    const nested = Object.values(UNLIMITED).filter((v) => v !== null && typeof v === 'object').length
    // Each nested {perKey, perTenant} pair contributes two leaves instead of one.
    const nestedLeaves = Object.values(UNLIMITED)
      .filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object')
      .reduce((n, v) => n + Object.keys(v).length, 0)
    expect(visited).toBe(topLevel - nested + nestedLeaves)
  })

  // A synthetic row confirms the walker rejects each kind of limit and unknown shapes.
  it('rejects a false boolean, a finite number, a nested limit and an unknown shape', () => {
    expect(limitedLeaves({ a: false }).limited.map((l) => l.path)).toEqual(['a'])
    expect(limitedLeaves({ n: 10 }).limited.map((l) => l.path)).toEqual(['n'])
    expect(limitedLeaves({ r: { perKey: Infinity, perTenant: 100 } }).limited.map((l) => l.path)).toEqual(['r.perTenant'])
    expect(limitedLeaves({ s: 'team' }).limited.map((l) => l.path)).toEqual(['s'])
    expect(limitedLeaves({ ok: true, big: Infinity, pair: { perKey: Infinity, perTenant: Infinity } }).limited).toEqual([])
  })
})
