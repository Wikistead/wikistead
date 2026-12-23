// Admin routes for the workspace invite link and its join-request queue. The joiner's side lives in the
// invitation sign-in routes. Every route requires tenant admin, including approving join requests,
// since approving someone is the same as inviting them.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { requireTenantAdmin } from '@wikistead/authz'
import { auditIfEntitled, type AuditChanges } from '../audit/sink.js'
import { tenantBaseUrl } from '../email/base-url.js'
import { canDeliverMail } from '../email/index.js'
import { resolveInviteDoors } from '../auth/invites.js'
import {
  createOrRegenerateInviteLink, disableInviteLink, getInviteLink, listInviteLinkJoins, parseInviteLinkSettings,
  updateInviteLink, INVITE_LINK_DEFAULT_EXPIRY_DAYS, INVITE_LINK_EXPIRY_DAYS, INVITE_LINK_MAX_USES_CAP,
  INVITE_LINK_MAX_DOMAINS, INVITE_LINK_REQUEST_TTL_DAYS, type InviteLinkView,
  scimProvisioningActive, countPendingInviteLinkRequests, listInviteLinkRequests, approveInviteLinkRequest,
  denyInviteLinkRequest,
} from '../auth/invite-links.js'
import { problem } from '../problem.js'

export async function inviteLinksPlugin(app: FastifyInstance) {
  // Which sign-in methods a link holder can use now. Password sign-up needs a mailed code, so it is
  // offered only when this workspace can send mail.
  async function doorsForLink(req: FastifyRequest): Promise<{ password: boolean; connections: number }> {
    const doors = await resolveInviteDoors(req.db, req.tenant, { email: null, operatorIssued: false, link: true })
    const { resolveTenantEmailDriver } = await import('@wikistead/hooks')
    const mail = doors.password && canDeliverMail(resolveTenantEmailDriver({ tenantId: req.tenant.id, plan: req.tenant.plan, kind: 'invite' }, req.server.email))
    return { password: doors.password && mail, connections: doors.connections.length }
  }

  async function present(req: FastifyRequest, link: InviteLinkView | null) {
    const address = link ? await tenantBaseUrl(req.db.sql, { id: req.tenant.id, slug: req.tenant.slug }) : null
    const { token, ...rest } = link ?? ({} as InviteLinkView)
    return link
      ? { ...rest, url: address?.url ? `${address.url}/invite?token=${token}` : null }
      : null
  }

  app.get('/members/invite-link', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const [link, joins, doors, scimManaged, pendingRequests] = await Promise.all([
      getInviteLink(req.db.sql), listInviteLinkJoins(req.db.sql), doorsForLink(req),
      scimProvisioningActive(req.db.sql), countPendingInviteLinkRequests(req.db.sql),
    ])
    return {
      link: await present(req, link),
      joins,
      doors,
      // While SCIM provisioning is on, no link is created, used or approved: the directory owns membership.
      scimManaged,
      pendingRequests,
      choices: {
        expiryDays: INVITE_LINK_EXPIRY_DAYS, defaultExpiryDays: INVITE_LINK_DEFAULT_EXPIRY_DAYS,
        maxUsesCap: INVITE_LINK_MAX_USES_CAP, maxDomains: INVITE_LINK_MAX_DOMAINS, requestTtlDays: INVITE_LINK_REQUEST_TTL_DAYS,
      },
    }
  })

  // Create the link, or regenerate it (the old one stops working in the same transaction).
  app.post<{ Body: unknown }>('/members/invite-link', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    let settings
    try { settings = parseInviteLinkSettings(req.body) } catch (e) {
      const err = e as { code?: string; message?: string }
      return problem(reply, 400, err.code ?? 'bad_request', err.message ?? 'invalid settings')
    }
    if (await scimProvisioningActive(req.db.sql)) {
      return problem(reply, 409, 'scim_managed', 'this workspace is provisioned by SCIM: its identity provider decides who is a member, so invite links are off')
    }
    // Refuse a link nobody could use while the admin is still on the screen, as for invites.
    const doors = await doorsForLink(req)
    if (!doors.password && doors.connections === 0) {
      return problem(reply, 400, 'no_way_in', 'nobody could join through a link right now — connect an identity provider, or turn on password sign-in with email delivery')
    }
    const { view, regenerated, previousId } = await createOrRegenerateInviteLink(req.db, { tenantId: req.tenant.id, actorSub: req.user.sub, settings })
    await req.db.tx(async (tx) => {
      if (regenerated) {
        await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'invite.link_regenerated', target: `invite_link:${view.id}`, changes: { invite_link: { from: previousId, to: view.id } } })
      } else {
        await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'invite.link_created', target: `invite_link:${view.id}` })
      }
    })
    return reply.code(201).send({ link: await present(req, view), regenerated })
  })

  // Change expiry / use limit / domains without changing the link itself.
  app.patch<{ Body: unknown }>('/members/invite-link', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    let settings
    try { settings = parseInviteLinkSettings(req.body) } catch (e) {
      const err = e as { code?: string; message?: string }
      return problem(reply, 400, err.code ?? 'bad_request', err.message ?? 'invalid settings')
    }
    const before = await getInviteLink(req.db.sql)
    const view = await updateInviteLink(req.db, { tenantId: req.tenant.id, settings })
    if (!view || !before) return problem(reply, 404, 'not_found', 'no invite link')
    const changes: AuditChanges = {}
    if (String(before.expiresAt?.toISOString() ?? null) !== String(view.expiresAt?.toISOString() ?? null)) changes.invite_link_expires_at = { from: before.expiresAt, to: view.expiresAt }
    if (before.maxUses !== view.maxUses) changes.invite_link_max_uses = { from: before.maxUses, to: view.maxUses }
    if (before.allowedDomains.join(',') !== view.allowedDomains.join(',')) changes.invite_link_allowed_domains = { from: before.allowedDomains, to: view.allowedDomains }
    if (before.requireApproval !== view.requireApproval) changes.invite_link_require_approval = { from: before.requireApproval, to: view.requireApproval }
    await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'invite.link_updated', target: `invite_link:${view.id}`, changes }))
    return { link: await present(req, view) }
  })

  // Turn the link off. Turning it on again creates a new token.
  app.delete('/members/invite-link', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const id = await disableInviteLink(req.db, { tenantId: req.tenant.id, actorSub: req.user.sub })
    if (!id) return problem(reply, 404, 'not_found', 'no invite link')
    await req.db.tx(async (tx) => auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'invite.link_disabled', target: `invite_link:${id}` }))
    return reply.code(204).send()
  })

  // Join requests (links with approval on).
  app.get('/members/invite-link/requests', async (req) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    return listInviteLinkRequests(req.db)
  })

  // Approve through the normal seat check. A full workspace returns 402 `seat_limit` and the request
  // keeps waiting. No seat is purchased.
  app.post<{ Params: { id: string } }>('/members/invite-link/requests/:id/approve', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const res = await approveInviteLinkRequest({ db: req.db, fga: app.fga, log: req.log }, req.tenant, { requestId: req.params.id, actorSub: req.user.sub })
    if (res.ok) return { sub: res.sub }
    if (res.reason === 'not_found' || res.reason === 'expired') return problem(reply, 404, 'request_not_found', 'no pending join request with this id')
    return problem(reply, 409, res.reason, res.reason === 'identifier_taken'
      ? 'this address already signs in to the workspace with a password'
      : 'another member already uses this address')
  })

  // Deny is final, and the requester is notified by mail.
  app.post<{ Params: { id: string } }>('/members/invite-link/requests/:id/deny', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const done = await denyInviteLinkRequest(req.db, req.tenant, { requestId: req.params.id, actorSub: req.user.sub })
    if (!done) return problem(reply, 404, 'request_not_found', 'no pending join request with this id')
    return reply.code(204).send()
  })
}
