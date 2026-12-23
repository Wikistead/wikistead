import type { FastifyInstance } from 'fastify'
import { requireTenantAdmin, requireConnectionManager, isTenantAdmin } from '@wikistead/authz'
import {
  mfaPolicyEntitled, adminWithFactorCount, secondFactorRequired, membersUnsatisfiedBy,
  secondFactorStance, stanceRefusal, floorFor, accountAmrMeets, callerFloorCredit, floorCallerOf, type FactorStance, type FloorCaller,
} from '../auth/factor-policy.js'
import { samlEntitled } from '../auth/saml-entitlement.js'
import { emit } from '@wikistead/events'
import { loginMethodCeiling, setPlatformLoginDisabled, anAdminHoldsAKey, SSO_FLOOR_REFUSAL } from '../auth/login-methods.js'
import { federatedWayInCount, resolveSsoStance } from '../auth/sso-stance.js'
import { ssoTestEvidence } from '../auth/sign-in-test.js'
import { auditIfEntitled } from '../audit/sink.js'
import { destroyUnsatisfiedSessions, countSweptSessions, readSession, SESSION_COOKIE } from '../auth/session.js'
import { isDeclaredAccountIssuer } from '../auth/account-issuer-proof.js'
import { loadPlatformOidc, platformOidcLabel } from '../auth/oidc.js'
import { resolveLogin } from './auth.js'
import { MAX_OIDC_CONNECTIONS } from './admin-connections.js'

// Admin view of the tenant's sign-in methods, plus the tenant-level switches (platform login,
// passwords, SSO and second-factor requirements). The GET is a display model and never an authz source.
// per method it reports the deployment ceiling, the tenant's own state, and what login actually offers.
// Platform login may only be turned off while the tenant's own IdP is effective, so the set of
// effective methods never becomes empty.
export interface LoginMethodState {
  inCeiling: boolean
  configured: boolean
  selected: boolean
  effective: boolean
}
export interface LoginMethodsView {
  methods: {
    'tenant-oidc': LoginMethodState
    // The operator's display name for the platform connection, if set.
    'platform-oidc': LoginMethodState & { blockedByStance?: boolean; label: string | null }
    saml: LoginMethodState & { entitled: boolean }
    // Password sign-in has nothing to configure, so `configured` is always true.
    local: LoginMethodState & { blockedByStance?: boolean }
  }
  // `selected` is the stored setting, and `biting` is whether it is in force right now (a federated
  // method is actually available). Selected but not biting is shown as such in the UI.
  // `testEvidence` summarises test sign-ins for the confirmation dialog. It is advisory only.
  ssoRequired: { selected: boolean; biting: boolean; testEvidence: { connections: number; tested: number; lastTestSucceededAt: string | null } }
  // `canEnable` and `stanceRefusals` report the PATCH preconditions ahead of time so the UI can explain
  // why an option is unavailable. `entitled` is the edition check, kept separate because "not on your
  // plan" and "nobody could satisfy it" need different fixes. `selected` is derived from `stance`.
  secondFactorRequired: {
    selected: boolean
    canEnable: boolean
    entitled: boolean
    stance: FactorStance
    stanceRefusals: Record<'any' | 'passkey' | 'totp', string | null>
    // Admin factors each stance needs, from `floorFor`, so the client does not duplicate the numbers.
    stanceFloors: Record<'any' | 'passkey' | 'totp', number>
  }
  // Whether the caller may change the switches and SSO exemptions. Those writes require tenant admin,
  // while the read is also open to `manage_connections`.
  canManageStance: boolean
  // The POST enforces the same cap, and this lets the UI disable the add button.
  oidcConnectionCap: number
}

/** How many SSO exemptions one response may carry. */
export const SSO_EXEMPTIONS_PAGE_LIMIT = 100

export async function adminLoginMethodsPlugin(app: FastifyInstance) {
  // The acting admin's own account-issuer sign-in counts toward the floor if it used a second factor.
  // Only for admins, only from the session cookie (a bearer token has no sign-in), and only when the
  // deployment declares an account issuer.
  const adminFloorCaller = async (req: { cookies?: Record<string, string | undefined>; user: { sub: string }; tenant: { id: string } }): Promise<FloorCaller | undefined> => {
    if (!isDeclaredAccountIssuer(true)) return undefined
    const sid = req.cookies?.[SESSION_COOKIE]
    const sess = sid ? await readSession(app.valkey, sid) : null
    if (!sess || sess.tenantId !== req.tenant.id || sess.sub !== req.user.sub) return undefined
    if (!(await isTenantAdmin(app.fga, req.user.sub, req.tenant.id))) return undefined
    return floorCallerOf(sess)
  }

  app.get('/admin/login-methods', async (req): Promise<LoginMethodsView> => {
    // Connection managers may read this so their settings page works. The PATCH stays admin-only:
    // closing sign-in methods and choosing exemptions can lock a workspace out.
    await requireConnectionManager(app.fga, req.user.sub, req.tenant.id)
    const ceiling = loginMethodCeiling()
    const available = await resolveLogin(req.db, req.tenant)
    const [oidcRow] = await req.db.sql<{ enabled: boolean }[]>`SELECT enabled FROM tenant_oidc ORDER BY sort, id LIMIT 1`
    const [samlRow] = await req.db.sql<{ enabled: boolean }[]>`SELECT enabled FROM tenant_saml LIMIT 1`.catch(() => [] as { enabled: boolean }[])
    // No catch here. A half-migrated schema should fail loudly and never render as "no stance".
    const [pref] = await req.db.sql<{ platform_login_disabled: boolean; local_login_enabled: boolean; sso_required: boolean }[]>`SELECT platform_login_disabled, local_login_enabled, sso_required FROM tenant_login_prefs LIMIT 1`
    const stance = await resolveSsoStance(req.db, req.tenant)
    const caller = await adminFloorCaller(req)
    return {
      canManageStance: await isTenantAdmin(app.fga, req.user.sub, req.tenant.id),
      oidcConnectionCap: MAX_OIDC_CONNECTIONS,
      ssoRequired: { selected: !!pref?.sso_required, biting: stance.biting, testEvidence: await ssoTestEvidence(req.db, req.tenant) },
      secondFactorRequired: {
        stance: await secondFactorStance(req.db),
        selected: await secondFactorRequired(req.db),
        canEnable: (await adminWithFactorCount(req.db, req.headers.host)) + callerFloorCredit('any', caller) > 0,
        entitled: mfaPolicyEntitled(req.tenant),
        stanceRefusals: {
          any: (await stanceRefusal(req.db, 'any', req.headers.host, caller))?.code ?? null,
          passkey: (await stanceRefusal(req.db, 'passkey', req.headers.host, caller))?.code ?? null,
          totp: (await stanceRefusal(req.db, 'totp', req.headers.host, caller))?.code ?? null,
        },
        stanceFloors: { any: floorFor('any'), passkey: floorFor('passkey'), totp: floorFor('totp') },
      },
      methods: {
        'tenant-oidc': {
          inCeiling: ceiling.has('tenant-oidc'),
          configured: oidcRow != null,
          selected: !!oidcRow?.enabled,
          effective: available.methods.has('tenant-oidc'),
        },
        'platform-oidc': {
          inCeiling: ceiling.has('platform-oidc'),
          configured: !!loadPlatformOidc(),
          label: platformOidcLabel(),
          selected: !pref?.platform_login_disabled, // absent row = on
          effective: available.methods.has('platform-oidc'),
          // A required-SSO stance overrides the platform preference.
          ...(stance.biting ? { blockedByStance: true } : {}),
        },
        saml: {
          inCeiling: ceiling.has('saml'),
          entitled: samlEntitled(req.tenant),
          configured: samlRow != null,
          selected: !!samlRow?.enabled,
          effective: available.methods.has('saml'),
        },
        local: {
          inCeiling: ceiling.has('local'),
          configured: true,
          selected: !!pref?.local_login_enabled, // absent row = off
          effective: available.methods.has('local'),
          ...(stance.biting && pref?.local_login_enabled ? { blockedByStance: true } : {}),
        },
      },
    }
  })

  /**
   * How many members a second-factor stance would sign out, for the confirmation dialog.
   * Uses the same query as the write path so the preview matches what happens.
   */
  app.get<{ Querystring: { kinds?: string } }>('/admin/login-methods/impact', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const asked = req.query?.kinds
    if (!asked || !['off', 'any', 'passkey', 'totp'].includes(asked)) {
      return reply.code(400).send({ error: 'unknown second-factor stance', code: 'bad_stance' })
    }
    const stance = asked as FactorStance
    const subs = stance === 'off' ? [] : await membersUnsatisfiedBy(req.db, stance, req.headers.host)
    // Counts members (sessions are not the unit). `signedOut` includes only members who currently hold a session
    // the sweep would remove.
    const signedOut = await countSweptSessions(app.valkey, req.tenant.id, subs, (amr) => accountAmrMeets(stance, amr))
    return { stance, unsatisfied: subs.length, signedOut }
  })

  app.patch<{ Body: { platformLoginEnabled?: boolean; localLoginEnabled?: boolean; ssoRequired?: boolean; secondFactorRequired?: boolean; secondFactorKinds?: string } }>('/admin/login-methods', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    // Second-factor stance. `secondFactorKinds` is the full setting, and the older boolean
    // `secondFactorRequired` is still accepted and maps to off/any.
    const asked: FactorStance | null =
      typeof req.body?.secondFactorKinds === 'string'
        ? (['off', 'any', 'passkey', 'totp'].includes(req.body.secondFactorKinds)
            ? req.body.secondFactorKinds as FactorStance
            : (() => { throw Object.assign(new Error('unknown second-factor stance'), { statusCode: 400, code: 'bad_stance' }) })())
        : typeof req.body?.secondFactorRequired === 'boolean'
          ? (req.body.secondFactorRequired ? 'any' : 'off')
          : null
    if (asked !== null) {
      const stance = asked
      const on = stance !== 'off'
      if (on && !mfaPolicyEntitled(req.tenant)) {
        throw Object.assign(new Error('a second-factor requirement is not available on this plan'),
          { statusCode: 402, code: 'mfa_policy_not_entitled' })
      }
      // Checked against the requested stance, whatever the transition: `any → passkey` keeps the
      // requirement on but can still lock a tenant out. This is the enforcing check, and the GET only mirrors it.
      const refusal = await stanceRefusal(req.db, stance, req.headers.host, await adminFloorCaller(req))
      if (refusal) throw Object.assign(new Error(refusal.message), { statusCode: 409, code: refusal.code })
      await req.db.tx(async (tx) => {
        // Read the previous value under FOR UPDATE so the audit entry cannot record a transition that a
        // concurrent write made untrue. A missing row means `off`, matching `factor-policy.ts`.
        const [prior] = await tx<[{ second_factor_kinds: string }?]>`
          SELECT second_factor_kinds FROM tenant_login_prefs WHERE tenant_id = ${req.tenant.id} FOR UPDATE`
        const from = prior?.second_factor_kinds ?? 'off'
        await tx`INSERT INTO tenant_login_prefs (tenant_id, second_factor_required, second_factor_kinds)
                 VALUES (${req.tenant.id}, ${on}, ${stance})
                 ON CONFLICT (tenant_id) DO UPDATE
                   SET second_factor_required = ${on}, second_factor_kinds = ${stance}, updated_at = now()`
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`,
          action: on ? 'tenant.second_factor_required_on' : 'tenant.second_factor_required_off',
          target: `tenant:${req.tenant.id}`,
          // `any → passkey` and `passkey → any` share an action name, so record the values. A no-op
          // still writes `{from: x, to: x}`, and an absent field means the action carries no values.
          changes: { second_factor_kinds: { from, to: stance } },
        })
      })
      if (on) {
        // The requirement is enforced at sign-in, so end existing sessions that no longer satisfy it.
        // Outside the transaction: a failed revocation must not roll back the stance, and sign-in
        // refuses these sessions anyway.
        const revoked = await destroyUnsatisfiedSessions(
          app.valkey, req.tenant.id, await membersUnsatisfiedBy(req.db, stance, req.headers.host),
          (amr) => accountAmrMeets(stance, amr))
        req.log.info({ tenantId: req.tenant.id, revoked }, 'second-factor policy on: revoked unsatisfied sessions')
      }
      // `required` is kept for existing subscribers.
      emit({ type: 'tenant.second_factor_policy_changed', tenantId: req.tenant.id, actorId: req.user.sub, required: on, kinds: stance })
      return reply.code(204).send()
    }

    if (typeof req.body?.ssoRequired === 'boolean') {
      const on = req.body.ssoRequired
      if (on) {
        if ((await federatedWayInCount(req.db, req.tenant)) === 0) {
          // Otherwise the setting would do nothing now and then close the other methods later, when a
          // connection is enabled, with no guard running.
          throw Object.assign(
            new Error('enable and verify a federated sign-in method (OIDC or SAML) before requiring SSO — otherwise the requirement would spring shut later with nobody watching.'),
            { statusCode: 409, code: 'own_idp_required' },
          )
        }
        // Exemptions exist for IdP outages, so at least one exempt admin must hold a password and
        // password sign-in must be on. Uses the shared predicate so the rule exists in one place.
        const exemptAdmin = await anAdminHoldsAKey(req.db, { exemptOnly: true })
        const [pref] = await req.db.sql<{ local_login_enabled: boolean }[]>`SELECT local_login_enabled FROM tenant_login_prefs LIMIT 1`
        if (!exemptAdmin || !pref?.local_login_enabled) {
          throw Object.assign(
            new Error(SSO_FLOOR_REFUSAL.needAnExemptAdmin),
            { statusCode: 409, code: 'sso_exemption_required' },
          )
        }
      }
      await req.db.tx(async (tx) => {
        // Same pattern as the second-factor stance: read the previous value under FOR UPDATE.
        // A missing row means `false`, as in the resolver.
        const [prior] = await tx<[{ sso_required: boolean }?]>`
          SELECT sso_required FROM tenant_login_prefs WHERE tenant_id = ${req.tenant.id} FOR UPDATE`
        const from = prior?.sso_required ?? false
        await tx`INSERT INTO tenant_login_prefs (tenant_id, sso_required) VALUES (${req.tenant.id}, ${on})
                 ON CONFLICT (tenant_id) DO UPDATE SET sso_required = ${on}, updated_at = now()`
        await auditIfEntitled(tx, req.tenant, {
          actor: `user:${req.user.sub}`,
          action: on ? 'tenant.sso_required_on' : 'tenant.sso_required_off',
          target: `tenant:${req.tenant.id}`,
          changes: { sso_required: { from, to: on } },
        })
      })
      const after = await resolveLogin(req.db, req.tenant)
      emit({ type: 'tenant.login_methods_updated', tenantId: req.tenant.id, actorId: req.user.sub, platformLoginEnabled: after.methods.has('platform-oidc') })
      return reply.code(204).send()
    }
    // Password sign-in. Turning it off must not remove the last available method.
    if (typeof req.body?.localLoginEnabled === 'boolean') {
      const on = req.body.localLoginEnabled
      if (!on) {
        // Required SSO depends on exempt admins being able to use a password, so passwords cannot be
        // turned off while it is on. Note: a billing downgrade that drops `samlSso` can still reach
        // the same state, since it is not a tenant write.
        const [pref] = await req.db.sql<{ sso_required: boolean }[]>`SELECT sso_required FROM tenant_login_prefs LIMIT 1`
        if (pref?.sso_required) {
          throw Object.assign(
            new Error(SSO_FLOOR_REFUSAL.passwordsAreWhatMakesItSafe),
            { statusCode: 409, code: 'sso_exemption_required' },
          )
        }
        const available = await resolveLogin(req.db, req.tenant)
        const others = [...available.methods].filter((m) => m !== 'local')
        if (others.length === 0) {
          throw Object.assign(
            new Error('this is the only way in — enable another sign-in method before turning passwords off.'),
            { statusCode: 409, code: 'login_lockout' },
          )
        }
      }
      await req.db.sql`INSERT INTO tenant_login_prefs (tenant_id, local_login_enabled) VALUES (${req.tenant.id}, ${on})
                       ON CONFLICT (tenant_id) DO UPDATE SET local_login_enabled = ${on}, updated_at = now()`
      // The event only carries the platform flag, so report its current value.
      const after = await resolveLogin(req.db, req.tenant)
      emit({
        type: 'tenant.login_methods_updated', tenantId: req.tenant.id, actorId: req.user.sub,
        platformLoginEnabled: after.methods.has('platform-oidc'),
      })
      return reply.code(204).send()
    }
    const enabled = req.body?.platformLoginEnabled
    if (typeof enabled !== 'boolean') {
      return reply.code(400).send({ error: 'platformLoginEnabled (boolean) or localLoginEnabled (boolean) is required' })
    }
    if (!enabled) {
      // Requires an effective tenant IdP. The check and the write are not one transaction, and the
      // break-glass path covers that race.
      const available = await resolveLogin(req.db, req.tenant)
      if (!available.methods.has('tenant-oidc') && !available.methods.has('saml')) {
        throw Object.assign(
          new Error('enable and verify OIDC or SAML before turning platform login off — otherwise nobody could sign in.'),
          { statusCode: 409, code: 'own_idp_required' },
        )
      }
    }
    await setPlatformLoginDisabled(req.db, req.tenant.id, !enabled)
    emit({ type: 'tenant.login_methods_updated', tenantId: req.tenant.id, actorId: req.user.sub, platformLoginEnabled: enabled })
    return reply.code(204).send()
  })

  // SSO exemptions: members who may still sign in with a password while SSO is required. Admin only, and
  // every change is audited in the same transaction. `hasCredential` shows which exemptions could
  // actually sign in today.
  app.get<{ Querystring: { limit?: string; cursor?: string } }>('/admin/sso-exemptions', async (req) => {
    // Exemptions are never pruned, so this list grows with membership and is paginated.
    // The cursor carries an epoch because a formatted timestamp would lose microseconds and
    // could stall the walk. `member_sub` breaks ties between rows created in the same instant.
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    const asked = Number.parseInt(req.query.limit ?? '', 10)
    const limit = Math.min(500, Math.max(1, Number.isFinite(asked) ? asked : SSO_EXEMPTIONS_PAGE_LIMIT))
    const bar = req.query.cursor?.indexOf('|') ?? -1
    const after = req.query.cursor && bar > 0
      ? { at: req.query.cursor.slice(0, bar), sub: req.query.cursor.slice(bar + 1) } : null
    // Role is included because the refusals ask for an exempt administrator with a password.
    // LEFT JOIN: exemptions have no FK to members and outlive them. Those rows show isAdmin=false.
    const rows = await req.db.sql<{ member_sub: string; created_at: Date; has_credential: boolean; role: string | null; cursor_at: string }[]>`
      SELECT se.member_sub, se.created_at, (lc.member_sub IS NOT NULL) AS has_credential, m.role,
             extract(epoch from se.created_at)::text AS cursor_at
      FROM sso_exemptions se
      LEFT JOIN local_credentials lc ON lc.member_sub = se.member_sub
      LEFT JOIN members m ON m.sub = se.member_sub
      WHERE TRUE
        ${after ? req.db.sql`AND (se.created_at, se.member_sub) > (to_timestamp(${after.at}::numeric), ${after.sub})` : req.db.sql``}
      ORDER BY se.created_at, se.member_sub
      LIMIT ${limit + 1}`
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    return {
      exemptions: page.map((r) => ({ memberSub: r.member_sub, createdAt: r.created_at, hasCredential: r.has_credential, isAdmin: r.role === 'admin' })),
      nextCursor: hasMore && last ? `${last.cursor_at}|${last.member_sub}` : null,
    }
  })

  app.put<{ Params: { sub: string } }>('/admin/sso-exemptions/:sub', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    // A member may be exempted before they have a password, but must belong to this tenant.
    const [member] = await req.db.sql<{ sub: string }[]>`SELECT sub FROM members WHERE sub = ${req.params.sub} AND deactivated_at IS NULL`
    if (!member) return reply.code(404).send({ error: 'member not found' })
    await req.db.tx(async (tx) => {
      await tx`INSERT INTO sso_exemptions (tenant_id, member_sub, created_by) VALUES (${req.tenant.id}, ${req.params.sub}, ${req.user.sub})
               ON CONFLICT (tenant_id, member_sub) DO NOTHING`
      await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'tenant.sso_exemption_granted', target: `member:${req.params.sub}` })
    })
    return reply.code(204).send()
  })

  app.delete<{ Params: { sub: string } }>('/admin/sso-exemptions/:sub', async (req, reply) => {
    await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    // The password itself is kept, but without the exemption it no longer works. While SSO is required,
    // the last exempt admin with a password cannot be removed, using the same predicate as the
    // precondition for turning SSO on.
    const stance = await resolveSsoStance(req.db, req.tenant)
    if (stance.selected) {
      const otherAdmin = await anAdminHoldsAKey(req.db, { exemptOnly: true, without: req.params.sub })
      const [self] = await req.db.sql<{ member_sub: string }[]>`
        SELECT member_sub FROM sso_exemptions WHERE member_sub = ${req.params.sub}`
      if (self && !otherAdmin) {
        throw Object.assign(
          new Error(SSO_FLOOR_REFUSAL.lastExemptAdmin),
          { statusCode: 409, code: 'sso_exemption_required' },
        )
      }
    }
    const gone = await req.db.tx(async (tx) => {
      const rows = await tx<{ member_sub: string }[]>`DELETE FROM sso_exemptions WHERE member_sub = ${req.params.sub} RETURNING member_sub`
      if (rows.length > 0) {
        await auditIfEntitled(tx, req.tenant, { actor: `user:${req.user.sub}`, action: 'tenant.sso_exemption_revoked', target: `member:${req.params.sub}` })
      }
      return rows.length > 0
    })
    if (!gone) return reply.code(404).send({ error: 'not exempt' })
    return reply.code(204).send()
  })
}
