// The authorization model DSL (infra/openfga/model.fga) must be in the server image and found there.

import { describe, it, expect } from 'vitest'
import { modelDslPathCandidates, chooseModelDslPath } from '../openfga-model-path.js'

describe('the model DSL ships with the image that needs it', () => {
  it('the resolver finds the DSL in a deploy tree, where the image puts it', () => {
    const present = new Set(['/app/model.fga'])
    const choice = chooseModelDslPath('/app/dist', (p) => present.has(p))
    expect(choice).toEqual({ kind: 'found', path: '/app/model.fga' })
  })

  it('the resolver still finds the DSL in a checkout, compiled or not', () => {
    for (const moduleDir of ['/repo/apps/server/src', '/repo/apps/server/dist']) {
      const present = new Set(['/repo/infra/openfga/model.fga'])
      const choice = chooseModelDslPath(moduleDir, (p) => present.has(p))
      expect(choice, moduleDir).toEqual({ kind: 'found', path: '/repo/infra/openfga/model.fga' })
    }
  })

  it('prefers the deploy layout and names both paths when neither exists', () => {
    const both = new Set(['/app/model.fga', '/repo/infra/openfga/model.fga'])
    // The deploy layout is listed first.
    const choice = chooseModelDslPath('/app/dist', (p) => both.has(p))
    expect(choice).toEqual({ kind: 'found', path: '/app/model.fga' })

    // The error names both candidates.
    const none = chooseModelDslPath('/app/dist', () => false)
    expect(none.kind).toBe('none')
    if (none.kind === 'none') expect(none.candidates).toEqual(modelDslPathCandidates('/app/dist'))
  })

  it('ignores environment variables', () => {
    // The authorization model must match the code, so there is no override.
    expect(modelDslPathCandidates('/app/dist')).toHaveLength(2)
  })

  it("migrate-editor's finalDsl resolves from its own depth, one level below the guard", async () => {
    // src/scripts is one level deeper than openfga-guard.ts. A wrong depth would still resolve in a
    // checkout but not in the image.
    const { finalDsl } = await import('../scripts/migrate-editor.js')
    expect(() => finalDsl()).not.toThrow()
    expect(finalDsl()).toContain('model')
  })
})
