// `pool.end()` waits for tenant handles still being released, and gives up (and reports it) if one
// never comes back. Otherwise shutdown can deadlock.
import { describe, it, expect, vi } from 'vitest'
import { pool, reserveTracked, reservedCount, waitForReserved } from '../db/pool.js'

describe('the pool does not end underneath a returning handle', () => {
  it('waits while a handle is still on its way back, then reports nothing outstanding', async () => {
    let busy = 2
    setTimeout(() => (busy = 1), 40)
    setTimeout(() => (busy = 0), 90)
    const t0 = Date.now()
    expect(await waitForReserved(() => busy, 5_000, 10)).toBe(0)
    // It waited.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80)
  })

  it('gives up at the bound and hands back what never returned', async () => {
    const t0 = Date.now()
    expect(await waitForReserved(() => 3, 120, 10)).toBe(3)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100)
    expect(Date.now() - t0).toBeLessThan(3_000) // bounded
  })

  it('counts a reserved handle out and back, and a double release does not under-count', async () => {
    const before = reservedCount()
    const handle = await reserveTracked()
    expect(reservedCount()).toBe(before + 1)
    handle.release()
    expect(reservedCount()).toBe(before)
    handle.release() // a second release must not push the count below the handles still out
    expect(reservedCount()).toBe(before)
  })

  // Runs last because it ends the pool.
  it('survives a handle that is released just after the shutdown starts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = await reserveTracked()
    setTimeout(() => handle.release(), 200)
    await pool.end()
    expect(reservedCount()).toBe(0)
    // It waited. A forced close would have been reported.
    expect(warn.mock.calls.flat().join(' ')).not.toContain('never returned')
    warn.mockRestore()
  })
})
