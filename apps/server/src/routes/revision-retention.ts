import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { deprecatedAlias } from '../api-version.js'
import type { Sql } from 'postgres'
import { requireTenantAdmin } from '@wikistead/authz'
import { REVISION_MAX_VERSIONS_CEILING, resolveRevisionRetention } from '../revision-retention.js'
import { problem } from '../problem.js'

// Admin routes for tightening revision retention (days and/or versions per page) below the plan
// ceiling. Ceiling logic lives in `resolveRevisionRetention`.
//
// On the wire, `null` means "unlimited" for a ceiling and "no additional restriction" for a
// setting, since JSON has no Infinity.

type Settings = { days: number | null; maxVersions: number | null }

async function readSettings(sql: Sql): Promise<Settings> {
  const [row] = await sql<{ revision_retention_days: number | null; revision_retention_max_versions: number | null }[]>`
    SELECT revision_retention_days, revision_retention_max_versions FROM tenant_settings LIMIT 1`
  return { days: row?.revision_retention_days ?? null, maxVersions: row?.revision_retention_max_versions ?? null }
}

export async function revisionRetentionPlugin(app: FastifyInstance) {
  const view = (plan: string, settings: Settings) => {
    const r = resolveRevisionRetention(plan, settings)
    return {
      days: settings.days,
      maxVersions: settings.maxVersions,
      daysAxisAvailable: r.daysAxisAvailable,
      daysCeiling: Number.isFinite(r.daysCeiling) ? r.daysCeiling : null,
      maxVersionsCeiling: r.maxVersionsCeiling,
      // Days after which a revision is actually deleted: the setting plus the grace period that
      // lets a plan change be undone. The client uses this value as-is.
      deleteCutoffDays: r.deleteCutoffDays,
    }
  }

  app.get('/admin/revision-retention', async (req, reply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    return view(req.tenant.plan, await readSettings(req.db.sql))
  })

  // JSON Merge Patch: an absent field is unchanged, null clears it. An empty body is a no-op.
  // Each 400 carries a `code` (`not_integer` | `no_days_axis` | `above_ceiling` with `ceiling`)
  // and the `field`, so the admin UI can say which rule rejected the value.
  // PUT remains as a deprecated alias.
  type RetentionBody = { Body: { days?: number | null; maxVersions?: number | null } }
  const patchRetention = async (req: FastifyRequest<RetentionBody>, reply: FastifyReply) => {
    try {
      await requireTenantAdmin(app.fga, req.user.sub, req.tenant.id)
    } catch {
      return problem(reply, 403, 'admin_required', 'admin only')
    }
    const body = req.body ?? {}
    const positiveInt = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v > 0
    const current = await readSettings(req.db.sql)
    const next: Settings = { ...current }
    const r = resolveRevisionRetention(req.tenant.plan, current)

    if ('days' in body && body.days !== undefined) {
      if (body.days !== null) {
        if (!positiveInt(body.days)) return problem(reply, 400, 'not_integer', 'days must be a positive whole number, or null', { field: 'days' })
        if (!r.daysAxisAvailable) return problem(reply, 400, 'no_days_axis', 'the day axis is not available on this plan', { field: 'days' })
        if (body.days > r.daysCeiling) return problem(reply, 400, 'above_ceiling', `days must be at most ${r.daysCeiling}`, { field: 'days', ceiling: r.daysCeiling })
      }
      next.days = body.days
    }
    if ('maxVersions' in body && body.maxVersions !== undefined) {
      if (body.maxVersions !== null) {
        if (!positiveInt(body.maxVersions)) return problem(reply, 400, 'not_integer', 'maxVersions must be a positive whole number, or null', { field: 'maxVersions' })
        if (body.maxVersions > REVISION_MAX_VERSIONS_CEILING) {
          return problem(reply, 400, 'above_ceiling', `maxVersions must be at most ${REVISION_MAX_VERSIONS_CEILING}`, { field: 'maxVersions', ceiling: REVISION_MAX_VERSIONS_CEILING })
        }
      }
      next.maxVersions = body.maxVersions
    }

    await req.db.sql`
      INSERT INTO tenant_settings (tenant_id, revision_retention_days, revision_retention_max_versions, updated_at)
      VALUES (${req.tenant.id}, ${next.days}, ${next.maxVersions}, now())
      ON CONFLICT (tenant_id) DO UPDATE SET revision_retention_days = ${next.days}, revision_retention_max_versions = ${next.maxVersions}, updated_at = now()
    `
    return view(req.tenant.plan, next)
  }
  app.patch<RetentionBody>('/admin/revision-retention', patchRetention)
  app.put<RetentionBody>('/admin/revision-retention', { preHandler: deprecatedAlias() }, patchRetention)
}
