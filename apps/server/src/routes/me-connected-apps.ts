import type { FastifyInstance } from 'fastify'
import { auditIfEntitled } from '../audit/sink.js'
import { listConnectedApps, revokeConnectedApp } from '../auth/mcp-oauth-refresh.js'
import { coarseDevice } from '../auth/user-agent.js'
import { noticeSecurityChange } from '../email/security-notice.js'
import { APP_DISCONNECTED_CLASS } from '../email/security-classes.js'
import { problem } from '../problem.js'
import { clientDisplayName } from './mcp-oauth-authorize.js'
import { sessionOrRefuse } from './me-sessions.js'

// Apps a member connected through the MCP consent page, and disconnecting them. Same rules as the session
// list: own rows only, cookie sessions only (an API key or app token cannot manage connections),
// same-origin check, and 404 for anything that is not the caller's.

export async function meConnectedAppsPlugin(app: FastifyInstance) {
  app.get('/me/connected-apps', async (req, reply) => {
    if (!(await sessionOrRefuse(app, req, reply))) return reply
    reply.header('cache-control', 'no-store')
    const apps = await listConnectedApps(req.db, req.tenant.id, req.user.sub)
    return { apps: apps.map((a) => ({ ...a, name: clientDisplayName(a.name) })) }
  })

  app.delete<{ Params: { clientId: string } }>('/me/connected-apps/:clientId', async (req, reply) => {
    if (!(await sessionOrRefuse(app, req, reply))) return reply
    const { clientId } = req.params
    const done = await req.db.tx(async (tx) => {
      if (!(await revokeConnectedApp(tx, req.tenant.id, req.user.sub, clientId))) return false
      await auditIfEntitled(tx, req.tenant, {
        actor: `user:${req.user.sub}`, action: 'member.app_revoked', target: `member:${req.user.sub}`,
        changes: { connected_app: { from: clientId, to: null } },
      })
      await noticeSecurityChange(tx, {
        tenantId: req.tenant.id, memberSub: req.user.sub, class: APP_DISCONNECTED_CLASS, device: coarseDevice(req.headers['user-agent']),
      }, (err, msg) => req.log.warn({ err }, msg))
      return true
    })
    return done ? reply.code(204).send() : problem(reply, 404, 'not_found', 'not found')
  })
}
