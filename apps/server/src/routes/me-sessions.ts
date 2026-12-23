import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sameOriginOk } from './auth-local.js'
import { auditIfEntitled } from '../audit/sink.js'
import {
  SESSION_COOKIE, readSession, listMemberSessions, destroyMemberSessionByHandle, destroyOtherOwnSessions,
} from '../auth/session.js'
import { coarseDevice } from '../auth/user-agent.js'
import { noticeSecurityChange } from '../email/security-notice.js'
import { OTHER_SESSIONS_SIGNED_OUT_CLASS } from '../email/security-classes.js'
import { problem } from '../problem.js'

// A member's own browser sessions: list, sign one out, or sign out all others.
//
// Everything goes through the caller's (tenant, sub) session index, and rows are addressed by a one-way
// digest of the sid, so another member's session cannot be named and unknown handles get a 404.
// Cookie sessions only: a leaked API key or bearer token must not be able to sign its owner out or read
// their sign-in history. Other callers get a 404.

/** The most rows one listing returns. Sign-out-everywhere-else reaches every session regardless. */
export const MAX_LISTED_SESSIONS = 50

/** The caller's session id, only when the request is authenticated by that session. */
async function currentSessionSid(app: FastifyInstance, req: FastifyRequest): Promise<string | null> {
  if (req.apiScope) return null
  const sid = req.cookies?.[SESSION_COOKIE]
  if (!sid) return null
  const sess = await readSession(app.valkey, sid)
  return sess && sess.tenantId === req.tenant.id && sess.sub === req.user.sub ? sid : null
}

/**
 * The session these routes act on, or the reply already sent. Requires a cookie session and a
 * same-origin request: SameSite=Lax still allows sibling subdomains, which could otherwise post a
 * body-less sign-out.
 */
export async function sessionOrRefuse(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const current = await currentSessionSid(app, req)
  if (!current) { await problem(reply, 404, 'not_found', 'not found'); return null }
  if (!sameOriginOk(req.headers as Record<string, unknown>, req.headers.host)) {
    await problem(reply, 403, 'cross_origin_refused', 'forbidden')
    return null
  }
  return current
}

export async function meSessionsPlugin(app: FastifyInstance) {
  app.get('/me/sessions', async (req, reply) => {
    const current = await sessionOrRefuse(app, req, reply)
    if (!current) return reply
    const all = await listMemberSessions(app.valkey, req.tenant.id, req.user.sub, current)
    // The current session sorts first so the cap never drops it.
    return { sessions: all.slice(0, MAX_LISTED_SESSIONS), more: Math.max(0, all.length - MAX_LISTED_SESSIONS) }
  })

  app.delete<{ Params: { id: string } }>('/me/sessions/:id', async (req, reply) => {
    const current = await sessionOrRefuse(app, req, reply)
    if (!current) return reply
    const outcome = await destroyMemberSessionByHandle(app.valkey, req.tenant.id, req.user.sub, req.params.id, current)
    if (outcome === 'current') {
      return problem(reply, 409, 'current_session', 'this is the session you are using; sign out instead')
    }
    if (outcome === 'not_found') return problem(reply, 404, 'not_found', 'not found')
    await req.db.tx((tx) => auditIfEntitled(tx, req.tenant, {
      actor: `user:${req.user.sub}`, action: 'member.session_revoked', target: `member:${req.user.sub}`,
    })).catch((err: unknown) => console.error('[member.session_revoked] audit write failed', err))
    return reply.code(204).send()
  })

  /**
   * Sign out every session but this one. A POST, because `DELETE /me/sessions` would read as "all of
   * them" and this must keep the current session.
   */
  app.post('/me/sessions/sign-out-others', async (req, reply) => {
    const current = await sessionOrRefuse(app, req, reply)
    if (!current) return reply
    const revoked = await destroyOtherOwnSessions(app.valkey, req.tenant.id, req.user.sub, current)
    // Notify the member only when something was signed out. Sessions live in Valkey, so this is queued
    // afterwards on a best-effort basis.
    if (revoked > 0) {
      await noticeSecurityChange(null, {
        tenantId: req.tenant.id, memberSub: req.user.sub, class: OTHER_SESSIONS_SIGNED_OUT_CLASS, device: coarseDevice(req.headers['user-agent']),
      }, (err, msg) => req.log.warn({ err }, msg))
    }
    await req.db.tx((tx) => auditIfEntitled(tx, req.tenant, {
      actor: `user:${req.user.sub}`, action: 'member.other_sessions_revoked', target: `member:${req.user.sub}`,
    })).catch((err: unknown) => console.error('[member.other_sessions_revoked] audit write failed', err))
    return reply.code(204).send()
  })
}
