import { describe, it, expect, afterEach } from 'vitest'
import {
  runInAuthzScope, openAuthzScope, setAuthzRestriction, currentAuthzScope,
  requireAuthzScope, resetAuthzScopeRequirement, authzScopeForCheck, SYSTEM_SCOPE,
} from '@wikistead/authz'

// The per-request authorization scope: concurrent requests do not share a restriction, a process
// that requires a scope throws on a check outside one, and collab and the CLI (which do not require
// it) are unaffected.
afterEach(() => resetAuthzScopeRequirement())

describe('the scope reaches what the request awaits', () => {
  it('two overlapping requests do not see each other', async () => {
    // Interleaved, so a single global variable would be caught.
    const seen: (string | null)[] = []
    const one = runInAuthzScope({ restriction: { spaces: new Set(['s1']) } }, async () => {
      await new Promise((r) => setTimeout(r, 20))
      seen.push([...(currentAuthzScope()?.restriction?.spaces ?? [])].join() || null)
    })
    const two = runInAuthzScope({ restriction: { spaces: new Set(['s2']) } }, async () => {
      await new Promise((r) => setTimeout(r, 5))
      seen.push([...(currentAuthzScope()?.restriction?.spaces ?? [])].join() || null)
    })
    await Promise.all([one, two])
    expect(seen.sort(), 'each kept its own').toEqual(['s1', 's2'])
    expect(currentAuthzScope(), 'and neither escaped').toBeNull()
  })

  it('the container opens empty and authentication fills it in', () => {
    // The restriction needs a database read, so the outermost hook opens an empty scope.
    let inside: ReturnType<typeof currentAuthzScope> = null
    openAuthzScope(() => {
      expect(currentAuthzScope()?.restriction, 'nothing known yet').toBeNull()
      setAuthzRestriction({ spaces: new Set(['s9']) })
      inside = currentAuthzScope()
    })
    expect([...(inside!.restriction?.spaces ?? [])]).toEqual(['s9'])
  })

  it('throws when filled in outside a scope', () => {
    // Ignoring it would drop the restriction (fail open).
    expect(() => setAuthzRestriction({ spaces: new Set(['s1']) })).toThrow(/outside an authorization scope/)
  })
})

describe('a process that declared the requirement crashes rather than opens', () => {
  it('a check outside a scope throws once declared', () => {
    expect(authzScopeForCheck(), 'undeclared: unrestricted, as it always was').toBe(SYSTEM_SCOPE)
    requireAuthzScope()
    expect(() => authzScopeForCheck()).toThrow(/outside an authorization scope/)
  })

  it('accepts any scope, including the system one', () => {
    requireAuthzScope()
    runInAuthzScope(SYSTEM_SCOPE, () => {
      expect(authzScopeForCheck().restriction, 'work that is no request is unrestricted').toBeNull()
    })
    openAuthzScope(() => { expect(() => authzScopeForCheck()).not.toThrow() })
  })

  it('collab and the CLI are untouched, because they never declare it', () => {
    expect(() => authzScopeForCheck()).not.toThrow()
    expect(authzScopeForCheck().restriction).toBeNull()
  })
})
