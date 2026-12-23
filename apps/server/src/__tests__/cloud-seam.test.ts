// The optional module mount hook: nothing is registered by default, so getCloudModules()
// is null. A registered mount runs with the host.
import { describe, it, expect, afterEach } from 'vitest'
import { registerCloudModules, getCloudModules, resetCloudModules } from '@wikistead/hooks'

afterEach(() => resetCloudModules())

describe('optional module mount (registerCloudModules / getCloudModules)', () => {
  it('defaults to null, so no module features run by default', () => {
    // Starts from a cleared registration and puts back whatever was registered before.
    const suiteMount = getCloudModules()
    resetCloudModules()
    try {
      expect(getCloudModules()).toBeNull()
    } finally {
      if (suiteMount) registerCloudModules(suiteMount)
    }
  })

  it('runs the registered mount with the host the core passes', async () => {
    const seen: unknown[] = []
    registerCloudModules((host) => { seen.push(host) })
    const mount = getCloudModules()
    expect(mount).not.toBeNull()
    const host = { fga: {}, tag: 'host' }
    await mount!(host)
    expect(seen).toEqual([host]) // same host object
  })

  it('reset restores the default', () => {
    registerCloudModules(() => {})
    expect(getCloudModules()).not.toBeNull()
    resetCloudModules()
    expect(getCloudModules()).toBeNull()
  })
})
