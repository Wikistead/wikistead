import type { FastifyInstance } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, checkRelation, writeTuples, deleteObjectTuples } from '@wikistead/authz'
import { resolveEntitlements } from '@wikistead/entitlements'
import type { TenantDb } from '../db/index.js'
import { renderPlantuml } from '../plantuml-render.js'
import { problem, problemFromLegacy } from '../problem.js'

// Saving page templates. A template is a snapshot of a page's published Markdown, stored in the
// `templates` table, whose audience is governed by the `template` FGA type. Saving is member-only
// and requires view access to the source page.

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode })

export type TemplateScope = 'personal' | 'space' | 'tenant'

export async function saveTemplate(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; fromPageId: string; name: string; scope: TemplateScope; spaceId?: string | null; plan?: string },
): Promise<{ id: string }> {
  const subject = `user:${args.userId}`
  // The saver must be able to view the source page, else 404 so non-viewers can't probe which
  // pages exist. This also rejects cross-tenant sources.
  const canView = await check(fga, subject, 'view', { type: 'page', id: args.fromPageId })
  if (!canView) throw httpError(404, 'not found')
  // Snapshot the published version. RLS also hides cross-tenant ids. A page with no published
  // version cannot become a template.
  const [src] = await db.sql<{ published_md: string | null }[]>`SELECT published_md FROM pages WHERE id = ${args.fromPageId}`
  if (!src) throw httpError(404, 'not found')
  if (src.published_md == null) throw httpError(400, 'page has no published version')
  const name = (args.name ?? '').trim()
  if (!name) throw httpError(400, 'name is required')
  // A space template's audience is the space's members (`viewer_member from space`), so public or
  // shared spaces never expose templates to guests. Saving requires the same relation: space
  // `view` would let public-space non-members and commenters write templates they cannot read.
  // 404 (never 403), so a saver who cannot see the space doesn't learn it exists.
  if (args.scope === 'space') {
    if (!args.spaceId) throw httpError(400, 'spaceId is required for a space-scope template')
    const canSaveHere = await checkRelation(fga, subject, 'viewer_member', { type: 'space', id: args.spaceId })
    if (!canSaveHere) throw httpError(404, 'not found')
  }
  const id = await db.tx(async (tx) => {
    // maxTemplates entitlement. Every plan is currently unlimited, so this does nothing. Checked
    // inside the transaction, like maxSpaces, so a future finite cap is race-free.
    if (args.plan !== undefined) {
      const ent = resolveEntitlements(args.plan)
      if (isFinite(ent.maxTemplates)) {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`template:${args.tenantId}`}))`
        const [{ count }] = await tx<[{ count: string }]>`SELECT count(*)::text AS count FROM templates`
        if (Number(count) >= ent.maxTemplates) throw httpError(403, 'template limit reached')
      }
    }
    const [row] = await tx<[{ id: string }]>`
      INSERT INTO templates (tenant_id, name, body_md, source_page_id, scope, space_id, created_by)
      VALUES (${args.tenantId}, ${name}, ${src.published_md}, ${args.fromPageId}, ${args.scope},
              ${args.scope === 'space' ? args.spaceId! : null}, ${args.userId})
      RETURNING id`
    const obj = `template:${row.id}`
    // Owner and tenant always. The scope tuple decides the audience (see the template type in model.fga).
    const tuples: { user: string; relation: string; object: string }[] = [
      { user: `tenant:${args.tenantId}`, relation: 'tenant', object: obj },
      { user: subject, relation: 'owner', object: obj },
    ]
    if (args.scope === 'space') tuples.push({ user: `space:${args.spaceId}`, relation: 'space', object: obj })
    if (args.scope === 'tenant') tuples.push({ user: `tenant:${args.tenantId}`, relation: 'audience_all', object: obj })
    // A personal template belongs to its owner alone, and the marker removes the workspace admin's
    // `manage` path. Space templates inherit the space's marker instead.
    if (args.scope === 'personal') tuples.push({ user: 'user:*', relation: 'personal', object: obj })
    // FGA writes last in the transaction so a failure rolls the row back. A rollback after a
    // partial FGA write can still orphan tuples, as with grantPageAccess. The row is the source of
    // truth for cleanup.
    await writeTuples(fga, tuples)
    return row.id
  })
  return { id }
}

// Template management (list / preview / rename / delete), governed by the template's `view` and
// `manage` (owner or tenant admin) relations. Non-viewers get 404 so templates cannot be probed.
// Viewers who cannot manage get 403 on rename/delete.
const canView = (fga: OpenFgaClient, userId: string, id: string) =>
  fga.check({ user: `user:${userId}`, relation: 'view', object: `template:${id}` }).then((r) => r.allowed ?? false)
const canManage = (fga: OpenFgaClient, userId: string, id: string) =>
  fga.check({ user: `user:${userId}`, relation: 'manage', object: `template:${id}` }).then((r) => r.allowed ?? false)

export interface TemplateSummary { id: string; name: string; scope: TemplateScope; spaceId: string | null; createdBy: string; createdAt: string; canManage: boolean }

// Templates the user may view, filtered through FGA (scope columns alone are not trusted). RLS
// keeps cross-tenant rows out. `canManage` lets the UI hide rename/delete, and the server re-checks.
// Bounded, since this makes two FGA calls per row.
export const TEMPLATES_PAGE_LIMIT = 50

export async function listTemplates(
  db: TenantDb, fga: OpenFgaClient, args: { userId: string; limit?: number },
): Promise<TemplateSummary[]> {
  const limit = Math.min(200, Math.max(1, args.limit ?? TEMPLATES_PAGE_LIMIT))
  const rows = await db.sql<{ id: string; name: string; scope: TemplateScope; space_id: string | null; created_by: string; created_at: Date }[]>`
    SELECT id, name, scope, space_id, created_by, created_at FROM templates
    ORDER BY created_at DESC, id DESC LIMIT ${limit}`
  const out: TemplateSummary[] = []
  for (const r of rows) {
    if (await canView(fga, args.userId, r.id)) {
      out.push({ id: r.id, name: r.name, scope: r.scope, spaceId: r.space_id, createdBy: r.created_by, createdAt: r.created_at.toISOString(), canManage: await canManage(fga, args.userId, r.id) })
    }
  }
  return out
}

// The stored body for a preview. null means 404 (not viewable or missing).
export async function getTemplate(db: TenantDb, fga: OpenFgaClient, args: { userId: string; id: string }): Promise<{ id: string; name: string; scope: TemplateScope; body: string } | null> {
  if (!(await canView(fga, args.userId, args.id))) return null
  const [r] = await db.sql<{ id: string; name: string; scope: TemplateScope; body_md: string }[]>`SELECT id, name, scope, body_md FROM templates WHERE id = ${args.id}`
  return r ? { id: r.id, name: r.name, scope: r.scope, body: r.body_md } : null
}

export async function renameTemplate(db: TenantDb, fga: OpenFgaClient, args: { userId: string; id: string; name: string }): Promise<void> {
  if (!(await canView(fga, args.userId, args.id))) throw httpError(404, 'not found') // existence-hidden
  if (!(await canManage(fga, args.userId, args.id))) throw httpError(403, 'forbidden') // viewable but not a manager
  const name = (args.name ?? '').trim()
  if (!name) throw httpError(400, 'name is required')
  const res = await db.sql`UPDATE templates SET name = ${name}, updated_at = now() WHERE id = ${args.id}`
  if (res.count === 0) throw httpError(404, 'not found')
}

export async function deleteTemplate(db: TenantDb, fga: OpenFgaClient, args: { userId: string; id: string }): Promise<void> {
  if (!(await canView(fga, args.userId, args.id))) throw httpError(404, 'not found')
  if (!(await canManage(fga, args.userId, args.id))) throw httpError(403, 'forbidden')
  // Delete the row and all its FGA tuples so the id stays 404 afterwards. Row first, FGA last, so
  // a failure rolls the row back.
  await db.tx(async (tx) => {
    const res = await tx`DELETE FROM templates WHERE id = ${args.id}`
    if (res.count === 0) throw httpError(404, 'not found')
    await deleteObjectTuples(fga, `template:${args.id}`)
  })
}

export async function templatesPlugin(app: FastifyInstance) {
  // Member-only (no `config.guest`). The explicit guard documents that guests cannot save and
  // protects against misconfiguration.
  app.post<{ Body: { fromPageId?: string; name?: string; scope?: TemplateScope; spaceId?: string | null } }>(
    '/templates', async (req, reply) => {
      if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
      const { fromPageId, name, scope, spaceId } = req.body ?? {}
      if (!fromPageId || (scope !== 'personal' && scope !== 'space' && scope !== 'tenant')) {
        return problemFromLegacy(reply, 400, 'fromPageId and a valid scope are required')
      }
      const t = await saveTemplate(req.db, app.fga, {
        tenantId: req.tenant.id,
        userId: req.user.sub,
        fromPageId,
        name: name ?? '',
        scope,
        spaceId: spaceId ?? null,
        plan: req.tenant.plan, // entitlement seam (inert while maxTemplates is Infinity)
      })
      return reply.code(201).send(t)
    },
  )

  // Management routes are member-only. Each one re-checks authorization, and the UI hiding actions is
  // only a convenience.
  app.get('/templates', async (req, reply) => {
    if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
    return listTemplates(req.db, app.fga, { userId: req.user.sub })
  })

  app.get<{ Params: { id: string } }>('/templates/:id', async (req, reply) => {
    if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
    const t = await getTemplate(req.db, app.fga, { userId: req.user.sub, id: req.params.id })
    if (!t) return problem(reply, 404, 'not_found', 'not found')
    return t
  })

  // PlantUML render for a template preview. Same as `POST /pages/:pageId/plantuml/render`, but
  // authorized on the template (404 for non-viewers). The source is a body the viewer can already
  // see, rendered by the same `renderPlantuml` with its existing SSRF/allowlist guard.
  // 200 image/png on success. 204 means fall back to the source, as for pages.
  app.post<{ Params: { id: string }; Body: { source?: string; theme?: string } }>('/templates/:id/plantuml/render', async (req, reply) => {
    if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
    if (!(await canView(app.fga, req.user.sub, req.params.id))) return problem(reply, 404, 'not_found', 'not found') // existence-hidden
    const source = req.body?.source
    if (typeof source !== 'string' || !source.trim()) return problemFromLegacy(reply, 400, 'source is required')
    const png = await renderPlantuml(source, { dark: req.body?.theme === 'dark' }) // dark → built-in !theme
    if (!png) return reply.code(204).send() // degrade: caller renders the source fence
    return reply.header('content-type', 'image/png').send(png)
  })

  app.patch<{ Params: { id: string }; Body: { name?: string } }>('/templates/:id', async (req, reply) => {
    if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
    await renameTemplate(req.db, app.fga, { userId: req.user.sub, id: req.params.id, name: req.body?.name ?? '' })
    return reply.code(204).send()
  })

  app.delete<{ Params: { id: string } }>('/templates/:id', async (req, reply) => {
    if (!req.user) return problemFromLegacy(reply, 401, 'unauthorized')
    await deleteTemplate(req.db, app.fga, { userId: req.user.sub, id: req.params.id })
    return reply.code(204).send()
  })
}
