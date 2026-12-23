// Checked on the exposition text the metrics listener serves, so a counter registered on another registry
// fails here.
import { describe, it, expect } from 'vitest'
import { metricsRegistry, registerHostCounter } from '../metrics.js'

describe('a host counter lands on the served registry', () => {
  it('appears in the exposition with its label, and value() reads it back', async () => {
    const c = registerHostCounter({ name: 'host_counter_probe_total', help: 'probe', labelNames: ['reason'] as const })
    expect(await c.value({ reason: 'a' })).toBeUndefined()
    c.inc({ reason: 'a' }); c.inc({ reason: 'a' }); c.inc({ reason: 'b' })
    expect(await c.value({ reason: 'a' })).toBe(2)
    expect(await c.value({ reason: 'b' })).toBe(1)
    const text = await metricsRegistry.metrics()
    expect(text).toContain('# TYPE host_counter_probe_total counter')
    expect(text).toContain('host_counter_probe_total{reason="a"} 2')
    expect(text).toContain('host_counter_probe_total{reason="b"} 1')
  })
  it('exports initial label sets at 0 (increase() alerts need the 0 sample)', async () => {
    const c = registerHostCounter({
      name: 'host_counter_initial_total', help: 'probe', labelNames: ['reason'] as const, initial: [{ reason: 'x' }, { reason: 'y' }],
    })
    expect(await c.value({ reason: 'x' })).toBe(0)
    expect(await c.value({ reason: 'z' })).toBeUndefined()
    const text = await metricsRegistry.metrics()
    expect(text).toContain('host_counter_initial_total{reason="x"} 0')
    expect(text).toContain('host_counter_initial_total{reason="y"} 0')
    c.inc({ reason: 'x' })
    expect(await c.value({ reason: 'x' })).toBe(1)
  })
})
