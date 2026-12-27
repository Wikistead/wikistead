// The background check that replaced the search ping in /readyz, driven by a stand-in driver.
import { describe, it, expect, vi } from 'vitest'
import { SearchUnavailableError } from '@wikistead/hooks'
import type { SearchDriver } from '../search/driver.js'
import { SearchHealth } from '../search/health.js'
import { FailureReporter } from '../failure-reporter.js'
import { searchUp } from '../metrics.js'
import { startStorage } from '../storage/start.js'

function make(driver: Partial<SearchDriver>) {
  const log = { warn: vi.fn() }
  const capture = vi.fn()
  let t = 0
  const now = () => t
  const health = new SearchHealth(driver as SearchDriver, log, new FailureReporter(log, capture, now), capture, now)
  return { health, capture, advance: (ms: number) => { t += ms } }
}
const metric = async () => (await searchUp.get()).values[0]!.value
const down = async () => { throw new SearchUnavailableError(new Error('connect ECONNREFUSED')) }

describe('SearchHealth', () => {
  it('writes the index settings once at boot, then only reads', async () => {
    const ensureIndex = vi.fn(async () => {})
    const checkIndex = vi.fn(async () => true)
    const { health } = make({ ensureIndex, checkIndex })
    await health.start()
    for (let i = 0; i < 20; i++) await health.check()
    expect(ensureIndex).toHaveBeenCalledTimes(1)
    expect(checkIndex).toHaveBeenCalledTimes(20)
    expect(health.up).toBe(true)
    expect(await metric()).toBe(1)
  })

  it('boots while search is down, reports the outage once, and sets the index up when it returns', async () => {
    const driver = { ensureIndex: vi.fn(down as () => Promise<void>), checkIndex: vi.fn(async () => true) }
    const { health, capture } = make(driver)
    await expect(health.start()).resolves.toBeUndefined()
    expect(health.up).toBe(false)
    expect(await metric()).toBe(0)
    for (let i = 0; i < 10; i++) await health.check()
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture.mock.calls[0]![0].message).toContain('ECONNREFUSED')

    driver.ensureIndex.mockImplementation(async () => {})
    const before = driver.ensureIndex.mock.calls.length
    for (let i = 0; i < 4; i++) await health.check()
    expect(driver.ensureIndex.mock.calls.length - before).toBe(1)
    expect(health.up).toBe(true)
    expect(await metric()).toBe(1)
    expect(capture).toHaveBeenCalledTimes(2) // the recovery
  })

  it('an engine that hangs does not hold the boot', async () => {
    const { health } = make({ ensureIndex: () => new Promise(() => {}) })
    const started = Date.now()
    await health.start(50)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(health.up).toBe(false)
  })

  it('sets the index up again when the engine comes back without its settings', async () => {
    const ensureIndex = vi.fn(async () => {})
    let configured = true
    const { health } = make({ ensureIndex, checkIndex: async () => configured })
    await health.start()
    configured = false
    await health.check()
    expect(ensureIndex).toHaveBeenCalledTimes(2)
  })

  it('reports failing searches once when the check itself passes, and not one or two', async () => {
    const { health, capture, advance } = make({ ensureIndex: async () => {}, checkIndex: async () => true })
    await health.start()
    const fail = () => health.workFailed(new SearchUnavailableError(new Error('timed out')))
    fail(); fail()
    expect(capture).not.toHaveBeenCalled()
    for (let i = 0; i < 50; i++) { advance(1000); fail() }
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('says nothing per search while the outage is already reported', async () => {
    const { health, capture } = make({ ensureIndex: down })
    for (let i = 0; i < 3; i++) await health.check()
    expect(capture).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 50; i++) health.workFailed(new SearchUnavailableError())
    expect(capture).toHaveBeenCalledTimes(1)
  })
})

describe('startStorage', () => {
  it('boots without the file store, reports once and keeps trying', async () => {
    const log = { error: vi.fn(), info: vi.fn() }
    let up = false
    const ensureBucket = vi.fn(async () => { if (!up) throw new Error('connect ECONNREFUSED') })
    await startStorage({ ensureBucket }, log, { retryMs: 5 })
    await vi.waitFor(() => expect(ensureBucket.mock.calls.length).toBeGreaterThan(3))
    expect(log.error).toHaveBeenCalledTimes(1)
    up = true
    await vi.waitFor(() => expect(log.info).toHaveBeenCalledTimes(1))
  })
})
