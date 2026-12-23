// HTTP routes for first-run setup (the logic is in setup/first-run.ts).
//
// Both run before tenant resolution, since a fresh instance has no workspace yet.
//   GET  /setup/status  200 { open: true } while setup is open, 404 otherwise.
//   POST /setup         completes setup and signs the new administrator in.
import type { FastifyInstance } from 'fastify'
import { completeSetup, setupState, invalidSetupField, type SetupInput } from '../setup/first-run.js'
import { sameOriginOk } from './auth-local.js'
import { PASSWORD_MIN_LENGTH } from '../auth/password-policy.js'
import { SESSION_COOKIE, establishMemberSession, sessionCookieOptions } from '../auth/session.js'
import { coarseDevice } from '../auth/user-agent.js'
import { acquireTenantDb } from '../db/index.js'
import { problem, problemFromLegacy, tooManyRequests } from '../problem.js'

// Failed token attempts per source address before it is blocked for a while. The token has
// 120 bits, so this is about keeping scanners out of the log. Guessing is not the threat.
const SETUP_FAILURES_MAX = 10
const SETUP_WINDOW_S = 15 * 60

export async function setupPlugin(app: FastifyInstance) {
  app.get('/setup/status', async (_req, reply) => {
    if ((await setupState()) !== 'pending') return problem(reply, 404, 'not_found', 'not found')
    return { open: true }
  })

  app.post<{ Body: Partial<Record<keyof SetupInput, unknown>> }>('/setup', async (req, reply) => {
    if ((await setupState()) !== 'pending') return problem(reply, 404, 'not_found', 'not found')
    // Same CSRF check as password sign-in: this request ends with a session cookie.
    if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
      return problem(reply, 403, 'cross_origin_refused', 'forbidden')
    }
    const rlKey = `rl:setup:${req.ip}`
    try {
      if (Number(await app.valkey.get(rlKey)) >= SETUP_FAILURES_MAX) {
        return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: SETUP_WINDOW_S, detail: 'too many attempts; wait a few minutes' })
      }
    } catch {
      return problemFromLegacy(reply, 503, 'temporarily unavailable') // fail closed, like every limiter here
    }

    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    const input: SetupInput = {
      token: str(req.body?.token).slice(0, 64),
      workspaceName: str(req.body?.workspaceName),
      displayName: str(req.body?.displayName),
      email: str(req.body?.email),
      password: str(req.body?.password),
    }
    const field = invalidSetupField(input)
    if (field) return problem(reply, 400, 'invalid_field', `${field} is missing or not valid`, { field })

    const res = await completeSetup({ fga: app.fga, valkey: app.valkey, log: req.log }, input)
    if (!res.ok) {
      switch (res.reason) {
        case 'unavailable': return problem(reply, 404, 'not_found', 'not found')
        case 'in_progress': return problem(reply, 409, 'setup_in_progress', 'setup is already being completed')
        case 'weak_password':
          return problem(reply, 400, 'weak_password', `password must be at least ${PASSWORD_MIN_LENGTH} characters`)
        case 'breached_password': return problem(reply, 400, 'breached_password', 'that password appears in a list of breached or commonly used passwords')
        case 'invalid_input': return problem(reply, 400, 'invalid_field', 'a field is missing or not valid')
        case 'bad_token': {
          try {
            const n = await app.valkey.incr(rlKey)
            if (n === 1) await app.valkey.expire(rlKey, SETUP_WINDOW_S)
          } catch { /* uncounted. The token's entropy is the real guard */ }
          req.log.warn({ ip: req.ip }, 'first-run setup: a wrong setup token was presented')
          return problem(reply, 403, 'bad_setup_token', 'that setup token is not right; copy it from the server log')
        }
      }
    }

    req.log.info({ tenantSlug: res.tenant.slug }, 'first-run setup completed; the setup door is now closed for good')
    const db = await acquireTenantDb(res.tenant)
    try {
      const sid = await establishMemberSession(
        { db, fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver },
        res.tenant,
        { sub: res.sub },
        // `local`: the built-in password login. Not `operator`, which would exempt the session
        // from a second-factor requirement.
        { localIdentity: true, door: 'local', device: coarseDevice(req.headers['user-agent']) },
      )
      reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions(req))
    } finally {
      await db.release()
    }
    return reply.code(201).send({ ok: true })
  })
}
