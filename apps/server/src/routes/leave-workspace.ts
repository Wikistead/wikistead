// POST /me/leave: the user leaves the current workspace immediately. No reauthentication, since a
// re-invite undoes it. The route only acts on `req.user.sub`, and guests and API keys are refused.
// Uses the normal member-removal transaction with the user as actor and target: authorship stays,
// API keys and MCP tokens are revoked, and sessions end.
import type { FastifyInstance } from 'fastify'
import { emit } from '@wikistead/events'
import { problem } from '../problem.js'
import { SESSION_COOKIE } from '../auth/session.js'
import { deletionGuard } from '../auth/account-deletion.js'
import { lockSeats } from '../auth/invites.js'
import { removeMemberInTx, finishMemberRemoval, type MemberRemovalState } from '../auth/member-removal.js'

export const LEAVE_WORKSPACE_PATH = '/me/leave'

export async function leaveWorkspacePlugin(app: FastifyInstance) {
  app.post(LEAVE_WORKSPACE_PATH, async (req, reply) => {
    const sub = req.user.sub
    const outcome = await req.db.tx(async (tx): Promise<{ refused: 'sole_admin' | 'sole_member' | 'managed_by_directory' } | { state: MemberRemovalState }> => {
      // Serializes concurrent leaves, so two last admins cannot both leave.
      await lockSeats(tx, req.tenant.id)
      const [member] = await tx<[{ role: string; groups: string[] | null }?]>`SELECT role, groups FROM members WHERE sub = ${sub}`
      if (!member) return { refused: 'sole_member' } // not reachable for an authenticated member
      const guard = await deletionGuard(tx, sub)
      if (guard) return { refused: guard }
      const state = await removeMemberInTx(tx, app.fga, req.tenant, { sub, role: member.role, groups: member.groups }, {
        auditActor: `user:${sub}`,
        auditAction: 'member.left',
      })
      return { state }
    })
    if ('refused' in outcome) {
      // The directory would provision the member straight back.
      if (outcome.refused === 'managed_by_directory') {
        return problem(reply, 409, 'managed_by_directory', "your membership is managed by your organisation's directory; ask your administrator to remove you")
      }
      return outcome.refused === 'sole_admin'
        ? problem(reply, 409, 'sole_admin', 'you are the last administrator of this workspace and it has other members; make someone else an administrator first')
        : problem(reply, 409, 'sole_member', 'you are the only member of this workspace; delete the workspace instead')
    }
    const deps = { fga: app.fga, valkey: app.valkey, searchDriver: app.searchDriver }
    await finishMemberRemoval(req.db, deps, req.tenant, sub, outcome.state)
    for (const keyId of outcome.state.revokedKeyIds) emit({ type: 'api_key.revoked', tenantId: req.tenant.id, keyId, actorId: sub })
    emit({ type: 'member.removed', tenantId: req.tenant.id, actorId: sub, targetSub: sub })
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return reply.code(204).send()
  })
}
