import { describe, it, expect } from 'vitest'
import { filterAuthorized } from '@wikistead/authz'

// filterAuthorized sends ids in chunks of 50, sequentially by default. Callers whose result is not a
// security gate may opt into a few concurrent lanes, up to a clamp.
//
// Capability 'edit' avoids the extra view/page cheap pass, keeping batch counts exact.
function fakeFga(delayMs = 0) {
  let inFlight = 0
  const stats = { batches: 0, maxInFlight: 0 }
  const fga = {
    async batchCheck({ checks }: { checks: { object: string; correlationId: string }[] }) {
      stats.batches += 1
      inFlight += 1
      stats.maxInFlight = Math.max(stats.maxInFlight, inFlight)
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
      inFlight -= 1
      return { result: checks.map((c) => ({ correlationId: c.correlationId, allowed: true })) }
    },
  } as unknown as Parameters<typeof filterAuthorized>[0]
  return { fga, stats }
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`)

describe('filterAuthorized batch pacing', () => {
  it('is strictly sequential by default', async () => {
    const { fga, stats } = fakeFga(1)
    await filterAuthorized(fga, 'user:u', 'edit', ids(200))
    expect(stats.batches, '200 ids = 4 batches of 50').toBe(4)
    expect(stats.maxInFlight, 'one request in flight at a time').toBe(1)
  })

  it('an opted-in caller overlaps a bounded number of batches', async () => {
    const { fga, stats } = fakeFga(1)
    await filterAuthorized(fga, 'user:u', 'edit', ids(2000), undefined, 'page', 4)
    expect(stats.batches, 'same number of batches').toBe(40)
    expect(stats.maxInFlight, 'up to 4 at once').toBeGreaterThan(1)
    expect(stats.maxInFlight, 'no more than requested').toBeLessThanOrEqual(4)
  })

  it('fan-out is clamped', async () => {
    const { fga, stats } = fakeFga(1)
    await filterAuthorized(fga, 'user:u', 'edit', ids(2000), undefined, 'page', 1000)
    expect(stats.maxInFlight, 'bounded').toBeLessThanOrEqual(8)
  })

  it('lanes do not change the result', async () => {
    const { fga } = fakeFga()
    const seq = await filterAuthorized(fga, 'user:u', 'edit', ids(120))
    const par = await filterAuthorized(fga, 'user:u', 'edit', ids(120), undefined, 'page', 4)
    expect([...par].sort()).toEqual([...seq].sort())
  })
})
