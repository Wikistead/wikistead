import { describe, it, expect } from 'vitest'
import { readBoolEnv, assertBoolEnvFlagsValid, KNOWN_BOOL_ENV_FLAGS } from '../env-bool.js'
import { buildApp } from '../app.js'

describe('readBoolEnv', () => {
  it('accepts every on spelling, case-insensitively', () => {
    for (const v of ['true', 'TRUE', '1', 'yes', 'YES', 'on', 'On']) {
      expect(readBoolEnv('X', v), v).toBe(true)
    }
  })

  it('accepts every off spelling, and unset/empty', () => {
    for (const v of ['false', 'FALSE', '0', 'no', 'off', '']) {
      expect(readBoolEnv('X', v), v).toBe(false)
    }
    expect(readBoolEnv('X', undefined)).toBe(false)
  })

  it('throws on an unrecognized value, naming the variable and its value', () => {
    expect(() => readBoolEnv('MY_FLAG', 'enabled')).toThrow(/MY_FLAG=enabled/)
  })

  it('the escape hatch logs an unrecognized value and treats it as off without throwing', () => {
    const errors: string[] = []
    const spy = (msg: string) => errors.push(msg)
    const original = console.error
    console.error = spy
    try {
      expect(readBoolEnv('ESCAPE_FLAG', 'enabled', { escapeHatch: true })).toBe(false)
    } finally {
      console.error = original
    }
    expect(errors.join('\n')).toMatch(/ESCAPE_FLAG=enabled/)
  })

  it('escape hatch still accepts a recognized value normally', () => {
    expect(readBoolEnv('ESCAPE_FLAG', '1', { escapeHatch: true })).toBe(true)
    expect(readBoolEnv('ESCAPE_FLAG', 'false', { escapeHatch: true })).toBe(false)
  })
})

// Some flags are read on each call, so a misspelled value would only surface as a 500 on the first
// request. `assertBoolEnvFlagsValid` reads them all at boot.
describe('assertBoolEnvFlagsValid', () => {
  const ENV_KEYS = KNOWN_BOOL_ENV_FLAGS
  const saved: Record<string, string | undefined> = {}
  function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    try {
      for (const k of ENV_KEYS) delete process.env[k]
      Object.assign(process.env, overrides)
      return fn()
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  }

  it('passes when every known flag is unset', () => {
    withEnv({}, () => expect(() => assertBoolEnvFlagsValid()).not.toThrow())
  })

  it('passes when every known flag has a recognized value', () => {
    withEnv(Object.fromEntries(ENV_KEYS.map((k) => [k, 'true'])), () => {
      expect(() => assertBoolEnvFlagsValid()).not.toThrow()
    })
  })

  it('throws, naming the flag, when a known flag has a misspelled value', () => {
    for (const k of ENV_KEYS) {
      withEnv({ [k]: 'treu' }, () => {
        expect(() => assertBoolEnvFlagsValid(), k).toThrow(new RegExp(`${k}=treu`))
      })
    }
  })
})

// Checks the real boot path: `buildApp()` itself must call the assertion.
describe('buildApp() calls assertBoolEnvFlagsValid at boot', () => {
  it('a misspelled known flag fails buildApp()', async () => {
    const key = 'STORAGE_QUOTA_ENFORCING'
    const saved = process.env[key]
    process.env[key] = 'treu'
    try {
      await expect(buildApp(), 'buildApp must fail on a misspelled bool flag')
        .rejects.toThrow(new RegExp(`${key}=treu`))
    } finally {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    }
  })
})
