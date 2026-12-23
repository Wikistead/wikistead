// The test runner rotates the OpenFGA store when it has grown too large, because batch checks slow
// down sharply as tuples accumulate over repeated runs. Tests the rotation decision in each branch.
import { describe, it, expect } from 'vitest'
// @ts-expect-error plain .mjs module
import { refreshVerdict, shouldRotate, REFRESH_THRESHOLD } from '../../../../scripts/server-test-store.mjs'

describe('rotation decision', () => {
  const fat = (REFRESH_THRESHOLD as number) + 1

  it('refuses a tree with no isolated stack, and a stack that is not the throwaway one', () => {
    // A fresh clone, CI before setup, and anything marked as a development stack.
    expect(refreshVerdict({ hasLocalEnv: false, marker: 'server-test', tuples: fat })).toBe('no-stack')
    expect(refreshVerdict({ hasLocalEnv: true, marker: undefined, tuples: fat })).toBe('not-mine')
    expect(refreshVerdict({ hasLocalEnv: true, marker: 'dev', tuples: fat })).toBe('not-mine')
  })

  it('leaves the store alone when it will not say how big it is', () => {
    // A stack that is down or a schema change should not fail the run here.
    expect(refreshVerdict({ hasLocalEnv: true, marker: 'server-test', tuples: null })).toBe('unknown')
    expect(refreshVerdict({ hasLocalEnv: true, marker: 'server-test', tuples: undefined })).toBe('unknown')
  })

  it('rotates only above the threshold', () => {
    expect(refreshVerdict({ hasLocalEnv: true, marker: 'server-test', tuples: 0 })).toBe('keep')
    expect(refreshVerdict({ hasLocalEnv: true, marker: 'server-test', tuples: REFRESH_THRESHOLD })).toBe('keep')
    expect(refreshVerdict({ hasLocalEnv: true, marker: 'server-test', tuples: fat })).toBe('rotate')
    expect(shouldRotate(REFRESH_THRESHOLD as number)).toBe(false)
    expect(shouldRotate(fat)).toBe(true)
  })

  it('sets the threshold between one run and the slow size', () => {
    // ~48k tuples made checks 4.4x slower, so the threshold must be below that.
    expect(REFRESH_THRESHOLD as number).toBeLessThan(48_364)
    // One run adds ~5.4k tuples, so the threshold must be above that or every run rotates.
    expect(REFRESH_THRESHOLD as number).toBeGreaterThan(5_426)
  })
})
