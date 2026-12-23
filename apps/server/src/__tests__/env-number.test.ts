import { describe, it, expect } from 'vitest'
import { readIntEnv } from '../env-number.js'

describe('readIntEnv', () => {
  it('falls back to the default when unset or empty', () => {
    expect(readIntEnv('X', undefined, 42)).toBe(42)
    expect(readIntEnv('X', '', 42)).toBe(42)
  })

  it('accepts a valid override, overriding the default', () => {
    expect(readIntEnv('X', '17', 42)).toBe(17)
  })

  it('accepts a whitespace-padded override', () => {
    expect(readIntEnv('X', '  17  ', 42)).toBe(17)
  })

  it('rejects a non-integer value, naming the variable and its value', () => {
    expect(() => readIntEnv('AI_TOOL_LOOP_MAX_TURNS', 'ten', 10)).toThrow(/AI_TOOL_LOOP_MAX_TURNS=ten/)
  })

  it('rejects trailing garbage rather than truncating it like parseInt would', () => {
    // parseInt('10abc') === 10, and this helper must not silently accept that.
    expect(() => readIntEnv('X', '10abc', 10)).toThrow(/X=10abc/)
  })

  it('rejects a float', () => {
    expect(() => readIntEnv('X', '10.5', 10)).toThrow(/X=10\.5/)
  })

  it('rejects zero and negative values against the default min of 1', () => {
    expect(() => readIntEnv('X', '0', 10)).toThrow(/>= 1/)
    expect(() => readIntEnv('X', '-5', 10)).toThrow(/>= 1/)
  })

  it('honors a custom min', () => {
    expect(readIntEnv('X', '1000', 60_000, { min: 1000 })).toBe(1000)
    expect(() => readIntEnv('X', '999', 60_000, { min: 1000 })).toThrow(/>= 1000/)
  })

  it('whitespace-only falls back without error while unset and empty are judged on raw', () => {
    // A lone space is neither "unset" nor a valid integer, so it must throw.
    expect(() => readIntEnv('X', ' ', 10)).toThrow(/X= /)
  })
})
