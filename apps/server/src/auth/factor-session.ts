// The state between a correct password and a presented or enrolled second factor. It has its own
// cookie instead of a `pending` flag on the session, so no route accepts it unless it opts in. It
// carries no groups, role or capabilities.
import type IORedis from 'ioredis'
import { randomBytes } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { isHttpsRequest } from './request-protocol.js'

export const FACTOR_COOKIE = 'wks_factor'
// Long enough to fetch a phone or install an authenticator app.
const TTL_S = 600

export interface FactorSession {
  tenantId: string
  sub: string
  /** whether this member has a factor to present, or has to enrol one first */
  enrolled: boolean
}

/**
 * `Path=/api` because the two consuming routes share no deeper prefix. `secure` follows the request
 * protocol (see session.ts).
 */
export function factorCookieOptions(req: Pick<FastifyRequest, 'headers' | 'protocol'>) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isHttpsRequest(req),
    path: '/api',
    maxAge: TTL_S,
  }
}

const key = (sid: string) => `factorsess:${sid}`

export async function createFactorSession(valkey: IORedis, data: FactorSession): Promise<string> {
  const sid = randomBytes(32).toString('base64url')
  await valkey.set(key(sid), JSON.stringify(data), 'EX', TTL_S)
  return sid
}

export async function readFactorSession(valkey: IORedis, sid: string | undefined): Promise<FactorSession | null> {
  if (!sid) return null
  const raw = await valkey.get(key(sid))
  if (!raw) return null
  try {
    return JSON.parse(raw) as FactorSession
  } catch {
    return null
  }
}

/** Delete once a full session exists, so it cannot be presented twice. */
export async function destroyFactorSession(valkey: IORedis, sid: string | undefined): Promise<void> {
  if (sid) await valkey.del(key(sid))
}
