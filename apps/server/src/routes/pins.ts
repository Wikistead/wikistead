import type { FastifyInstance } from 'fastify'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, filterAuthorized } from '@wikistead/authz'
import type { TenantDb } from '../db/index.js'
import { problem } from '../problem.js'

// Per-member pins (spaces and pages). RLS scopes rows to the tenant, and every query
// also filters on `member_sub = <caller>`, since RLS alone would let members of
// the same tenant touch each other's pins.
//
// Pinning requires FGA `view`. A non-viewable and a missing resource both return
// the same 404. On display, a pin is shown only if the resource still exists and
// the caller can still view it, so a stale pin never leaks a title. Guests are
// rejected: no pin route opts into `config: { guest }`.

export type PinResourceType = 'space' | 'page'

export interface Pin {
  id: string
  resourceType: PinResourceType
  resourceId: string
  title: string
  position: number
  // Page pins only: the owning space, so the sidebar can show its name and icon. Viewing
  // the page implies viewing its space (view_base_from_space), so this reveals nothing new.
  space?: { id: string; name: string; iconImageUrl: string | null }
}

interface PinRow {
  id: string
  resource_type: string
  resource_id: string
  position: number
  // NULL when the resource row is gone.
  space_name: string | null
  page_title: string | null
  // A page pin's owning space. NULL for space pins and missing pages.
  page_space_id: string | null
  page_space_name: string | null
  page_space_icon_key: string | null
}

// The caller's viewable pins, ordered per type by position.
export async function listPins(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { memberSub: string },
): Promise<Pin[]> {
  const rows = await db.sql<PinRow[]>`
    SELECT mp.id, mp.resource_type, mp.resource_id, mp.position,
           s.name  AS space_name,
           p.title AS page_title,
           s2.id              AS page_space_id,
           s2.name            AS page_space_name,
           ss2.icon_image_key AS page_space_icon_key
    FROM member_pins mp
    LEFT JOIN spaces s ON mp.resource_type = 'space' AND s.id = mp.resource_id
    LEFT JOIN pages  p ON mp.resource_type = 'page'  AND p.id = mp.resource_id
    LEFT JOIN spaces s2 ON mp.resource_type = 'page' AND s2.id = p.space_id
    LEFT JOIN space_settings ss2 ON ss2.space_id = s2.id
    WHERE mp.member_sub = ${args.memberSub}
    ORDER BY mp.resource_type, mp.position, mp.created_at
  `
  // The resource row must still exist under the tenant RLS.
  const live = rows.filter((r) => (r.resource_type === 'space' ? r.space_name !== null : r.page_title !== null))

  // FGA view. filterAuthorized only handles pages, so spaces are checked one by one.
  const subject = `user:${args.memberSub}`
  const pageIds = live.filter((r) => r.resource_type === 'page').map((r) => r.resource_id)
  const viewablePages = await filterAuthorized(fga, subject, 'view', pageIds)

  const out: Pin[] = []
  for (const r of live) {
    if (r.resource_type === 'page') {
      if (!viewablePages.has(r.resource_id)) continue
      // iconImageUrl uses the same shape as the spaces list.
      const space = r.page_space_id
        ? { id: r.page_space_id, name: r.page_space_name ?? '', iconImageUrl: r.page_space_icon_key ? `/spaces/${r.page_space_id}/icon-image` : null }
        : undefined
      out.push({ id: r.id, resourceType: 'page', resourceId: r.resource_id, title: r.page_title ?? '', position: r.position, space })
    } else {
      const ok = await check(fga, subject, 'view', { type: 'space', id: r.resource_id })
      if (!ok) continue
      out.push({ id: r.id, resourceType: 'space', resourceId: r.resource_id, title: r.space_name ?? '', position: r.position })
    }
  }
  return out
}

/**
 * How many pins one member may hold, per resource type. It bounds the list and is no
 * product limit, so only a script or a runaway client should reach it.
 */
export const MAX_PINS_PER_TYPE = 200

// Requires the resource to exist and be viewable, and answers 404 otherwise.
// Idempotent: re-pinning returns the existing pin.
export async function createPin(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; memberSub: string; resourceType: PinResourceType; resourceId: string },
): Promise<Pin> {
  if (args.resourceType !== 'space' && args.resourceType !== 'page') {
    throw Object.assign(new Error('invalid resource type'), { statusCode: 400 })
  }
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 })

  // A cross-tenant id yields no row under RLS, so it gets the same 404.
  const [resource] =
    args.resourceType === 'space'
      ? await db.sql<{ title: string }[]>`SELECT name AS title FROM spaces WHERE id = ${args.resourceId}`
      : await db.sql<{ title: string }[]>`SELECT title FROM pages WHERE id = ${args.resourceId}`
  if (!resource) throw notFound()

  const canView = await check(fga, `user:${args.memberSub}`, 'view', { type: args.resourceType, id: args.resourceId })
  if (!canView) throw notFound()

  // A cap instead of pagination: reorder takes the full id list and the sidebar shows the
  // whole set. Re-pinning an existing pin is still allowed at the cap since it adds no row.
  const [{ n: pinned }] = await db.sql<[{ n: number }]>`
    SELECT count(*)::int AS n FROM member_pins
     WHERE tenant_id = ${args.tenantId} AND member_sub = ${args.memberSub} AND resource_type = ${args.resourceType}`
  if (pinned >= MAX_PINS_PER_TYPE) {
    const [already] = await db.sql<[{ id: string }?]>`
      SELECT id FROM member_pins
       WHERE tenant_id = ${args.tenantId} AND member_sub = ${args.memberSub}
         AND resource_type = ${args.resourceType} AND resource_id = ${args.resourceId}`
    if (!already) {
      throw Object.assign(new Error('too many pins'), { statusCode: 409, code: 'pin_limit' })
    }
  }

  const [row] = await db.sql<{ id: string; position: number }[]>`
    INSERT INTO member_pins (tenant_id, member_sub, resource_type, resource_id, position)
    VALUES (
      ${args.tenantId}, ${args.memberSub}, ${args.resourceType}, ${args.resourceId},
      (SELECT COALESCE(MAX(position) + 1, 0) FROM member_pins
       WHERE tenant_id = ${args.tenantId} AND member_sub = ${args.memberSub} AND resource_type = ${args.resourceType})
    )
    ON CONFLICT (tenant_id, member_sub, resource_type, resource_id) DO NOTHING
    RETURNING id, position
  `
  if (row) return { id: row.id, resourceType: args.resourceType, resourceId: args.resourceId, title: resource.title, position: row.position }
  // Conflict = already pinned, so return the existing row (idempotent).
  const [existing] = await db.sql<{ id: string; position: number }[]>`
    SELECT id, position FROM member_pins
    WHERE tenant_id = ${args.tenantId} AND member_sub = ${args.memberSub}
      AND resource_type = ${args.resourceType} AND resource_id = ${args.resourceId}
  `
  return { id: existing.id, resourceType: args.resourceType, resourceId: args.resourceId, title: resource.title, position: existing.position }
}

// Another member's pin id matches no row, so it gets the same 404 as a missing id.
export async function deletePin(db: TenantDb, args: { id: string; memberSub: string }): Promise<boolean> {
  const result = await db.sql`
    DELETE FROM member_pins WHERE id = ${args.id} AND member_sub = ${args.memberSub}
  `
  return result.count > 0
}

// Persist a new order for the caller's pins of one type. Ids the caller does not own
// (or of the other type) match no row and are ignored.
export async function reorderPins(
  db: TenantDb,
  args: { memberSub: string; resourceType: PinResourceType; orderedIds: string[] },
): Promise<void> {
  if (args.resourceType !== 'space' && args.resourceType !== 'page') {
    throw Object.assign(new Error('invalid resource type'), { statusCode: 400 })
  }
  if (!Array.isArray(args.orderedIds) || args.orderedIds.some((id) => typeof id !== 'string')) {
    throw Object.assign(new Error('orderedIds must be a string array'), { statusCode: 400 })
  }
  await db.tx(async (tx) => {
    for (let i = 0; i < args.orderedIds.length; i++) {
      await tx`
        UPDATE member_pins SET position = ${i}
        WHERE id = ${args.orderedIds[i]} AND member_sub = ${args.memberSub} AND resource_type = ${args.resourceType}
      `
    }
  })
}

// Called inside the page/space delete transactions so rows don't accumulate. Not
// required for correctness: listPins drops orphaned pins anyway.
export async function deletePinsForResources(sql: Sql, resourceIds: string[]): Promise<void> {
  if (resourceIds.length === 0) return
  await sql`DELETE FROM member_pins WHERE resource_id = ANY(${resourceIds})`
}

// ── Fastify plugin ────────────────────────────────────────────────────────
// Member-only: no route opts into `config: { guest }`, so the auth hook rejects guest tokens.

export async function pinsPlugin(app: FastifyInstance) {
  app.get('/pins', async (req) => listPins(req.db, app.fga, { memberSub: req.user.sub }))

  app.post<{ Body: { resourceType: PinResourceType; resourceId: string } }>('/pins', async (req, reply) => {
    const pin = await createPin(req.db, app.fga, {
      tenantId: req.tenant.id,
      memberSub: req.user.sub,
      resourceType: req.body?.resourceType,
      resourceId: String(req.body?.resourceId ?? ''),
    })
    return reply.code(201).send(pin)
  })

  app.delete<{ Params: { id: string } }>('/pins/:id', async (req, reply) => {
    const removed = await deletePin(req.db, { id: req.params.id, memberSub: req.user.sub })
    if (!removed) return problem(reply, 404, 'not_found', 'not found')
    return reply.code(204).send()
  })

  app.patch<{ Body: { resourceType: PinResourceType; orderedIds: string[] } }>('/pins/reorder', async (req, reply) => {
    await reorderPins(req.db, {
      memberSub: req.user.sub,
      resourceType: req.body?.resourceType,
      orderedIds: req.body?.orderedIds ?? [],
    })
    return reply.code(204).send()
  })
}
