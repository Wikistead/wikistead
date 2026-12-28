import type IORedis from 'ioredis'
import { readIntEnv } from './env-number.js'

// Shared fixed-window rate limiter.
export const API_RATE_LIMIT_WINDOW_S = readIntEnv('API_RATE_LIMIT_WINDOW_S', process.env.API_RATE_LIMIT_WINDOW_S, 60, { min: 0 })

// INCR, with an expiry set on the first hit. Returns whether still within `max`. `max === Infinity` skips Valkey.
export async function bumpRateBucket(valkey: IORedis, key: string, max: number, windowS: number): Promise<boolean> {
  if (max === Infinity) return true
  const n = await valkey.incr(key)
  if (n === 1) await valkey.expire(key, windowS)
  return n <= max
}

// Take up to `want` units from a bucket of `max` per `windowS` and return how many were granted. The
// ungranted part is given back so a refused burst does not use up the window. INCRBY/DECRBY is not
// atomic, but racing callers can only be granted less, never more.
export async function takeRateBudget(valkey: IORedis, key: string, want: number, max: number, windowS: number): Promise<number> {
  if (want <= 0) return 0
  if (max === Infinity) return want
  const n = await valkey.incrby(key, want)
  if (n === want) await valkey.expire(key, windowS)
  const over = Math.max(0, n - max)
  const granted = Math.max(0, want - over)
  if (granted < want) await valkey.decrby(key, want - granted)
  return granted
}
