// `AI_CUSTOM_ENDPOINT_ALLOWED` is read once at import, so each env value needs vi.resetModules()
// and a fresh import.
import { describe, it, expect, vi, afterEach } from 'vitest'

const MODULE = '../ai/custom-endpoint-flag.js'

async function importWithEnv(value: string | undefined) {
  vi.resetModules()
  const saved = process.env.AI_ALLOW_CUSTOM_ENDPOINT
  if (value === undefined) delete process.env.AI_ALLOW_CUSTOM_ENDPOINT
  else process.env.AI_ALLOW_CUSTOM_ENDPOINT = value
  try {
    return await import(MODULE)
  } finally {
    if (saved === undefined) delete process.env.AI_ALLOW_CUSTOM_ENDPOINT
    else process.env.AI_ALLOW_CUSTOM_ENDPOINT = saved
  }
}

afterEach(() => { vi.resetModules() })

describe('AI_CUSTOM_ENDPOINT_ALLOWED', () => {
  it('is false when the env var is unset', async () => {
    const { AI_CUSTOM_ENDPOINT_ALLOWED } = await importWithEnv(undefined)
    expect(AI_CUSTOM_ENDPOINT_ALLOWED).toBe(false)
  })

  it('is true for every accepted "on" spelling', async () => {
    for (const v of ['true', '1', 'yes', 'on', 'TRUE']) {
      const { AI_CUSTOM_ENDPOINT_ALLOWED } = await importWithEnv(v)
      expect(AI_CUSTOM_ENDPOINT_ALLOWED, v).toBe(true)
    }
  })

  it('is false for every accepted "off" spelling', async () => {
    for (const v of ['false', '0', 'no', 'off']) {
      const { AI_CUSTOM_ENDPOINT_ALLOWED } = await importWithEnv(v)
      expect(AI_CUSTOM_ENDPOINT_ALLOWED, v).toBe(false)
    }
  })

  it('an unrecognized value fails at import (boot), not per request', async () => {
    await expect(importWithEnv('enabled')).rejects.toThrow(/AI_ALLOW_CUSTOM_ENDPOINT=enabled/)
  })

  it('is fixed at import and later env changes have no effect', async () => {
    const { AI_CUSTOM_ENDPOINT_ALLOWED: onAtImport } = await importWithEnv('true')
    // Reverting the opt-in must require a restart.
    process.env.AI_ALLOW_CUSTOM_ENDPOINT = 'false'
    expect(onAtImport).toBe(true) // still the boot-time value
    process.env.AI_ALLOW_CUSTOM_ENDPOINT = 'true'
  })
})
