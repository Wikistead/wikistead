// The site gate. Self-hosted deployments register no gate, so everything is allowed.
// With a gate, loops that act outside the site's own stores stop when it says no, authorization repair
// and search keep running, and a gate that fails counts as no.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { registerSiteGate, resetSiteGateForTests, mayDoExternalWork, assertSiteGateRegistered, siteGateRegistered, exitUnlessPrimary } from '../site-gate.js'
import { startOutboxDrainWorker } from '../db/outbox-lease.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
afterEach(() => { resetSiteGateForTests(); vi.restoreAllMocks() })

describe('gate registration', () => {
  it('allows everything when no gate is registered', async () => {
    expect(siteGateRegistered()).toBe(false)
    expect(await mayDoExternalWork('anything')).toBe(true)
  })

  it('passes the work label to a registered gate', async () => {
    const asked: string[] = []
    registerSiteGate({ mayRun: (w) => { asked.push(w); return w === 'allowed-work' } })
    expect(await mayDoExternalWork('allowed-work')).toBe(true)
    expect(await mayDoExternalWork('other')).toBe(false)
    expect(asked).toEqual(['allowed-work', 'other'])
  })

  it('treats a throwing or rejecting gate as no', async () => {
    registerSiteGate({ mayRun: () => { throw new Error('lease unreadable') } })
    expect(await mayDoExternalWork('x')).toBe(false)
    registerSiteGate({ mayRun: () => Promise.reject(new Error('r2 down')) })
    expect(await mayDoExternalWork('x')).toBe(false)
  })

  it('the boot check throws without a gate and passes with one', () => {
    expect(() => assertSiteGateRegistered('boot')).toThrow(/no site gate is registered/)
    registerSiteGate({ mayRun: () => true })
    expect(() => assertSiteGateRegistered('boot')).not.toThrow()
  })
})

describe('outbox drain', () => {
  const run = async (opts: { external?: boolean } | undefined, gateAnswer: boolean | 'none') => {
    if (gateAnswer !== 'none') registerSiteGate({ mayRun: () => gateAnswer })
    let drained = 0
    const stop = startOutboxDrainWorker(async () => { drained++; return 0 }, 10, 'probe', opts)
    await sleep(120)
    stop()
    return drained
  }

  it('runs an external loop with no gate or when the gate says yes', async () => {
    expect(await run({ external: true }, 'none')).toBeGreaterThan(0)
    resetSiteGateForTests()
    expect(await run({ external: true }, true)).toBeGreaterThan(0)
  })

  it('skips an external loop when the gate says no', async () => {
    expect(await run({ external: true }, false)).toBe(0)
  })

  it('keeps non-external loops running when the gate says no', async () => {
    expect(await run(undefined, false)).toBeGreaterThan(0)
    resetSiteGateForTests()
    expect(await run({ external: false }, false)).toBeGreaterThan(0)
  })

  it('resumes an external loop when the gate says yes again', async () => {
    let answer = false
    registerSiteGate({ mayRun: () => answer })
    let drained = 0
    const stop = startOutboxDrainWorker(async () => { drained++; return 0 }, 10, 'probe', { external: true })
    await sleep(60)
    expect(drained).toBe(0)
    answer = true
    await sleep(120)
    stop()
    expect(drained).toBeGreaterThan(0)
  })
})

describe('a CLI entry point', () => {
  it('runs normally with no gate', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    await exitUnlessPrimary('storage-gc')
    expect(exit).not.toHaveBeenCalled()
  })

  it('exits 0 and names itself when the gate says no', async () => {
    registerSiteGate({ mayRun: () => false })
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    await exitUnlessPrimary('storage-gc')
    expect(exit).toHaveBeenCalledWith(0)
    expect(String(log.mock.calls[0]?.[0])).toContain('storage-gc')
  })

  it('the gate is asked under the label cli:<name>', async () => {
    const asked: string[] = []
    registerSiteGate({ mayRun: (w) => { asked.push(w); return true } })
    await exitUnlessPrimary('revisions-gc')
    expect(asked).toEqual(['cli:revisions-gc'])
  })
})
