import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { OpenFgaClient } from '@openfga/sdk'
import { check } from '@wikistead/authz'
import { assertPageViewable } from '../page-view-gate.js'
import { resolveEntitlements, decideAllowance } from '@wikistead/entitlements'
import { emit } from '@wikistead/events'
import { fanOutFeedEvent } from './notifications.js'
import { guestAttachRateAllowed, guestAttachMaxBytes } from '../abuse-rate.js'
import { makeS3Key } from '../storage/driver.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import type { TenantDb } from '../db/index.js'
import { requireBody } from './require-body.js'
import { tooManyRequests } from '../problem.js'
import { API_RATE_LIMIT_WINDOW_S } from '../rate-limit.js'

// Upload TTL: short enough to limit leaked-URL exposure, long enough for large files.
const PUT_TTL  = 15 * 60   // 15 minutes
// Download URLs are bearer tokens, so they are short-lived and requested per view.
const GET_TTL  = 5  * 60   // 5 minutes

interface AttachmentRow {
  id: string; tenant_id: string; page_id: string
  filename: string; content_type: string; size_bytes: number | null
  s3_key: string; status: string; created_at: Date; confirmed_at: Date | null
  inline_kind: InlineKind
}
export interface AttachmentSummary {
  id: string; filename: string; contentType: string
  sizeBytes: number | null; createdAt: Date
}

// Inline classification, sniffed from the object's leading bytes at confirm. The declared
// content_type comes from the client and is not trusted. Only passive kinds render inline.
// HTML, SVG and XML sniff to 'none' because inline active content would be stored XSS.
export type InlineKind = 'pdf' | 'image' | 'none'
const SNIFF_BYTES = 512
// Above this size even an inline kind is offered as a download only.
export const INLINE_MAX_BYTES = 25 * 1024 * 1024

export function sniffInlineKind(bytes: Uint8Array): InlineKind {
  const startsWith = (sig: number[], at = 0) => sig.every((b, i) => bytes[at + i] === b)
  if (startsWith([0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf' // %PDF-
  if (startsWith([0x89, 0x50, 0x4e, 0x47])) return 'image' // PNG
  if (startsWith([0xff, 0xd8, 0xff])) return 'image' // JPEG
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return 'image' // GIF8
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return 'image' // RIFF….WEBP
  return 'none'
}

// Presign a PUT URL for direct upload and create a 'pending' row, hidden until confirmed.
// Requires `edit` on the page. A presigned URL cannot be revoked before its TTL expires.
export async function presignAttachment(
  db: TenantDb,
  storage: StorageDriver,
  fga: OpenFgaClient,
  // Exactly one of userId (member) or guest (edit share link). Both go through the same `edit` check, and
  // guests pass current_time so link expiry applies.
  args: { tenantId: string; plan: string; pageId: string; userId?: string; guest?: { shareLinkId: string }; filename: string; contentType: string; sizeBytes?: number },
): Promise<{ attachmentId: string; uploadUrl: string; expiresAt: string }> {
  const subject = args.userId ? `user:${args.userId}` : `share_link:${args.guest!.shareLinkId}`
  const context = args.userId ? undefined : { current_time: new Date().toISOString() }
  const canEdit = await check(fga, subject, 'edit', { type: 'page', id: args.pageId }, context)
  if (!canEdit) throw Object.assign(new Error('forbidden'), { statusCode: 403 })

  // Storage quota: new uploads are refused at or over the cap, and existing files are untouched. Only
  // confirmed sizes count, so concurrent presigns can overshoot slightly. Unlimited plans skip the SUM.
  const quota = resolveEntitlements(args.plan).maxStorageBytes
  if (isFinite(quota)) {
    const [{ used }] = await db.sql<[{ used: string }]>`
      SELECT COALESCE(SUM(size_bytes), 0)::text AS used
      FROM attachments WHERE tenant_id = ${args.tenantId} AND status = 'confirmed'
    `
    // The declared size only allows an early refusal. Confirm reads the real size from storage.
    if (!decideAllowance(Number(used), quota).allowed || Number(used) + (args.sizeBytes ?? 0) > quota) {
      throw Object.assign(new Error('storage quota exceeded'), { statusCode: 402, code: 'storage_quota' })
    }
  }

  // Pre-generate the UUID so we can include it in the S3 key before INSERT.
  const [{ id }] = await db.sql<[{ id: string }]>`SELECT gen_random_uuid()::text AS id`
  const s3Key = makeS3Key(args.tenantId, args.pageId, id, args.filename)
  await db.sql`
    INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, s3_key, status)
    VALUES (${id}, ${args.tenantId}, ${args.pageId}, ${args.filename}, ${args.contentType}, ${s3Key}, 'pending')
  `

  const uploadUrl = await storage.presignPut(s3Key, { contentType: args.contentType, ttlSeconds: PUT_TTL })
  const expiresAt = new Date(Date.now() + PUT_TTL * 1000).toISOString()
  return { attachmentId: id, uploadUrl, expiresAt }
}

// Confirm an upload (pending → confirmed). The size comes from HeadObject, never from the client.
// Returns 404 if the id is unknown or not pending.
export async function confirmAttachment(
  db: TenantDb,
  storage: StorageDriver,
  fga: OpenFgaClient,
  // Same principals as presignAttachment. A guest's anonId only attributes the feed event.
  args: { id: string; tenantId: string; userId?: string; guest?: { shareLinkId: string; anonId?: string } },
): Promise<AttachmentSummary & { downloadUrl: string }> {
  const [row] = await db.sql<AttachmentRow[]>`
    SELECT * FROM attachments WHERE id = ${args.id} AND status = 'pending'
  `
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })

  // Same `edit` check as presign. Without it the answer is 404, so the attachment's existence is not
  // revealed.
  const subject = args.userId ? `user:${args.userId}` : `share_link:${args.guest!.shareLinkId}`
  const context = args.userId ? undefined : { current_time: new Date().toISOString() }
  const canEdit = await check(fga, subject, 'edit', { type: 'page', id: row.page_id }, context)
  if (!canEdit) throw Object.assign(new Error('not found'), { statusCode: 404 })

  // Retry HeadObject briefly: some S3 gateways (e.g. SeaweedFS) are not read-after-write consistent,
  // so the object may not be visible right after the client's PUT returns.
  let sizeBytes: number | undefined
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      sizeBytes = (await storage.headObject(row.s3_key)).sizeBytes
      break
    } catch {
      if (attempt < 4) await new Promise((r) => setTimeout(r, 150))
    }
  }
  if (sizeBytes === undefined) {
    throw Object.assign(new Error('upload not found in storage; upload to the presigned URL first'), { statusCode: 400 })
  }

  // Guest per-file size cap, checked against the real size (members are bound by the storage quota
  // instead). An oversize upload's object and row are both removed.
  if (!args.userId) {
    const maxBytes = await guestAttachMaxBytes(db, args.tenantId)
    if (sizeBytes > maxBytes) {
      await storage.deleteObject(row.s3_key).catch(() => {}) // best-effort, and GC sweeps stragglers
      await db.sql`DELETE FROM attachments WHERE id = ${args.id}`
      throw Object.assign(new Error('attachment too large for a guest upload'), { statusCode: 413 })
    }
  }

  // A sniff failure falls back to 'none' (download only) and does not block the confirm.
  let inlineKind: InlineKind = 'none'
  try {
    inlineKind = sniffInlineKind(await storage.getObjectHead(row.s3_key, SNIFF_BYTES))
  } catch { /* unreadable head → 'none' */ }

  // The feed event is written in the same transaction, and the helper skips unpublished pages.
  const [pg] = await db.sql<[{ published_at: Date | null; space_id: string }?]>`
    SELECT published_at, space_id FROM pages WHERE id = ${row.page_id}`
  await db.tx(async (tx) => {
    await tx`
      UPDATE attachments
      SET status = 'confirmed', size_bytes = ${sizeBytes}, confirmed_at = now(), inline_kind = ${inlineKind}
      WHERE id = ${args.id}
    `
    // Guests are attributed by their pseudonymous session id.
    const actor = args.userId ? `user:${args.userId}` : (args.guest!.anonId ?? `guest:${args.guest!.shareLinkId}`)
    await fanOutFeedEvent(tx, { tenantId: args.tenantId, eventType: 'attachment.confirmed', pageId: row.page_id, spaceId: pg?.space_id ?? null, actor, publishedAt: pg?.published_at ?? null, shareLinkId: args.userId ? null : (args.guest?.shareLinkId ?? null) })
  })
  const downloadUrl = await storage.presignGet(row.s3_key, { ttlSeconds: GET_TTL, disposition: { type: 'attachment', filename: row.filename } })
  emit({ type: 'attachment.confirmed', tenantId: args.tenantId, attachmentId: row.id, pageId: row.page_id, actorId: args.userId ?? args.guest!.anonId ?? `guest:${args.guest!.shareLinkId}` })
  return { id: row.id, filename: row.filename, contentType: row.content_type, sizeBytes, createdAt: row.created_at, downloadUrl }
}

// A reader who cannot edit the owning page sees only attachments that a published body references:
// a file uploaded while editing stays as private as the draft until a publish shows it. A body may
// reference another page's attachment, so a published page the reader can view that references it
// also counts. Callers check `view` on the owning page first. Editors (members and edit-link guests)
// see every attachment, as they see the draft.
const ATTACHMENT_SCHEME = 'wks-attachment:'
const OTHER_REFERRERS_CHECKED = 20

// Whether `md` references attachment `id`: `wks-attachment:<id>` followed by a character that cannot
// continue an id, so one id is never taken for a longer one that starts with it.
export function bodyReferencesAttachment(md: string, id: string): boolean {
  const needle = `${ATTACHMENT_SCHEME}${id}`
  for (let at = md.indexOf(needle); at !== -1; at = md.indexOf(needle, at + 1)) {
    if (!/[A-Za-z0-9_-]/.test(md.charAt(at + needle.length))) return true
  }
  return false
}
export async function attachmentVisibleToReader(
  db: Pick<TenantDb, 'sql'>,
  fga: OpenFgaClient,
  args: { attachmentId: string; pageId: string; subject: string; context?: { current_time: string } },
): Promise<boolean> {
  if (await check(fga, args.subject, 'edit', { type: 'page', id: args.pageId }, args.context)) return true
  // LIKE narrows the candidates and bodyReferencesAttachment decides. `_` is a LIKE wildcard, which
  // only widens the candidates.
  const like = `%${ATTACHMENT_SCHEME}${args.attachmentId.replace(/[\\%]/g, '\\$&')}%`
  const [own] = await db.sql<{ published_md: string }[]>`
    SELECT published_md FROM pages
     WHERE id = ${args.pageId} AND published_at IS NOT NULL AND deleted_at IS NULL AND published_md LIKE ${like}`
  if (own && bodyReferencesAttachment(own.published_md, args.attachmentId)) return true
  const others = await db.sql<{ id: string; published_md: string }[]>`
    SELECT id, published_md FROM pages
     WHERE id <> ${args.pageId} AND published_at IS NOT NULL AND deleted_at IS NULL AND published_md LIKE ${like}
     ORDER BY published_at DESC
     LIMIT ${OTHER_REFERRERS_CHECKED}`
  for (const o of others) {
    if (!bodyReferencesAttachment(o.published_md, args.attachmentId)) continue
    if (await check(fga, args.subject, 'view', { type: 'page', id: o.id }, args.context)) return true
  }
  return false
}

// Presigned GET URL for a confirmed attachment, issued only after `view` on the attachment's own page
// passes (members and guests alike). Pending and deleted rows are 404.
//
// subject is "user:<sub>" or "share_link:<id>". Guests pass current_time so link expiry applies. A share
// link grants view only on its own resource, so a check against another page fails without extra binding.
export async function downloadAttachment(
  db: TenantDb,
  storage: StorageDriver,
  fga: OpenFgaClient,
  args: { id: string; subject: string; context?: { current_time: string } },
): Promise<{ downloadUrl: string; filename: string; expiresAt: string; sizeBytes: number | null; inlineKind: InlineKind }> {
  const [row] = await db.sql<AttachmentRow[]>`SELECT * FROM attachments WHERE id = ${args.id}`
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  // Check view before status, so a non-viewer cannot tell a deleted attachment from one they may not see.
  await assertPageViewable(fga, args.subject, row.page_id, args.context)
  if (row.status === 'pending') throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (row.status === 'deleted') throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (!(await attachmentVisibleToReader(db, fga, { attachmentId: row.id, pageId: row.page_id, subject: args.subject, context: args.context }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }

  // `Content-Disposition: attachment` makes the browser download storage-served bytes without rendering
  // Inline viewing goes through the proxy route instead.
  const downloadUrl = await storage.presignGet(row.s3_key, { ttlSeconds: GET_TTL, disposition: { type: 'attachment', filename: row.filename } })
  return {
    downloadUrl, filename: row.filename, expiresAt: new Date(Date.now() + GET_TTL * 1000).toISOString(),
    // size_bytes is BIGINT, which the driver returns as a string.
    sizeBytes: row.size_bytes == null ? null : Number(row.size_bytes), inlineKind: row.inline_kind ?? 'none',
  }
}

// Stream an inline-viewable attachment through the app so the server controls the headers: the
// sniffed Content-Type, `nosniff` and a restrictive CSP. A presigned URL cannot carry `nosniff`.
// Same check order as download. Only PDFs are served here (images use their own path). Anything
// else is 415, and oversize files are 413.
const INLINE_CONTENT_TYPE: Record<Exclude<InlineKind, 'none'>, string> = { pdf: 'application/pdf', image: 'application/octet-stream' }
export async function inlineAttachment(
  db: TenantDb,
  storage: StorageDriver,
  fga: OpenFgaClient,
  args: { id: string; subject: string; context?: { current_time: string } },
): Promise<{ bytes: Uint8Array; contentType: string; filename: string }> {
  const [row] = await db.sql<AttachmentRow[]>`SELECT * FROM attachments WHERE id = ${args.id}`
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  await assertPageViewable(fga, args.subject, row.page_id, args.context)
  if (row.status === 'pending') throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (row.status === 'deleted') throw Object.assign(new Error('not found'), { statusCode: 404 })
  if (!(await attachmentVisibleToReader(db, fga, { attachmentId: row.id, pageId: row.page_id, subject: args.subject, context: args.context }))) {
    throw Object.assign(new Error('not found'), { statusCode: 404 })
  }
  if (row.inline_kind !== 'pdf') throw Object.assign(new Error('not inline-viewable'), { statusCode: 415 })
  if (Number(row.size_bytes ?? 0) > INLINE_MAX_BYTES) throw Object.assign(new Error('too large to view inline'), { statusCode: 413 })
  const bytes = await storage.getObject(row.s3_key)
  return { bytes, contentType: INLINE_CONTENT_TYPE[row.inline_kind], filename: row.filename }
}

// Confirmed attachments on a page. Requires view on the page. A reader who cannot edit it sees only
// the ones its published body references (see attachmentVisibleToReader).
export const ATTACHMENTS_PAGE_LIMIT = 200

export async function listAttachments(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { pageId: string; userId: string },
): Promise<AttachmentSummary[]> {
  await assertPageViewable(fga, `user:${args.userId}`, args.pageId)
  const canEdit = await check(fga, `user:${args.userId}`, 'edit', { type: 'page', id: args.pageId })
  let published = ''
  if (!canEdit) {
    const [p] = await db.sql<{ published_md: string | null }[]>`
      SELECT published_md FROM pages WHERE id = ${args.pageId} AND published_at IS NOT NULL AND deleted_at IS NULL`
    published = p?.published_md ?? ''
    if (!published.includes(ATTACHMENT_SCHEME)) return []
  }

  const rows = await db.sql<AttachmentRow[]>`
    SELECT id, filename, content_type, size_bytes, created_at
    FROM attachments
    WHERE page_id = ${args.pageId} AND status = 'confirmed'
    -- id breaks ties: a multi-file upload creates rows with the same timestamp.
    ORDER BY created_at, id
    LIMIT ${ATTACHMENTS_PAGE_LIMIT}
  `
  return rows
    .filter((r) => canEdit || bodyReferencesAttachment(published, r.id))
    .map(r => ({ id: r.id, filename: r.filename, contentType: r.content_type, sizeBytes: r.size_bytes, createdAt: r.created_at }))
}

// Delete an attachment and queue its object for purge in one transaction. The object outlives the row
// for the purge grace period, so a point-in-time database restore still finds its bytes. Requires
// manage on the page, and a missing or already-deleted row is 404.
export async function deleteAttachment(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { id: string; userId: string },
): Promise<void> {
  const [row] = await db.sql<AttachmentRow[]>`SELECT * FROM attachments WHERE id = ${args.id}`
  // Check manage before revealing the row's state, so callers without it always get 404.
  if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 })
  const canManage = await check(fga, `user:${args.userId}`, 'manage', { type: 'page', id: row.page_id })
  if (!canManage) throw Object.assign(new Error('not found'), { statusCode: 404 })
  // Legacy soft-deleted rows are purged by the storage collector.
  if (row.status === 'deleted') throw Object.assign(new Error('not found'), { statusCode: 404 })

  await db.tx(async (tx) => {
    const [gone] = await tx<{ tenant_id: string; s3_key: string }[]>`DELETE FROM attachments WHERE id = ${args.id} AND status <> 'deleted' RETURNING tenant_id, s3_key`
    if (!gone) throw Object.assign(new Error('not found'), { statusCode: 404 }) // a concurrent delete won
    await enqueueStoragePurge(tx, { tenantId: gone.tenant_id, kind: 'attachment', s3Key: gone.s3_key })
  })
  emit({ type: 'attachment.deleted', tenantId: row.tenant_id, attachmentId: row.id, pageId: row.page_id, actorId: args.userId })
}

export async function attachmentsPlugin(app: FastifyInstance) {
  type PresignBody = { filename: string; contentType: string }
  // Members or an edit-link guest. Guests are rate-limited here, and their size cap applies at confirm.
  // Served on two paths: the space id is never used, and a guest with a page link is not told which
  // space the page is in, so guests use the page-addressed path.
  const presign = async (req: FastifyRequest<{ Params: { pageId: string }; Body: PresignBody }>, reply: FastifyReply) => {
    const body = requireBody(req.body)
    if (!req.user && req.guest && !(await guestAttachRateAllowed(app.valkey, req.db, { tenantId: req.tenant.id, shareLinkId: req.guest.shareLinkId, anonId: req.guest.anonId }))) {
      return tooManyRequests(reply, { code: 'attach_rate', retryAfterS: API_RATE_LIMIT_WINDOW_S, detail: 'rate limited', extras: { reason: 'attach_rate' } })
    }
    const result = await presignAttachment(req.db, app.storageDriver, app.fga, {
      tenantId: req.tenant.id,
      plan: req.tenant.plan,
      pageId: req.params.pageId,
      ...(req.user ? { userId: req.user.sub } : { guest: { shareLinkId: req.guest!.shareLinkId } }),
      filename: body.filename,
      contentType: body.contentType,
    })
    return reply.code(201).send(result)
  }
  app.post<{ Params: { spaceId: string; pageId: string }; Body: PresignBody }>(
    '/spaces/:spaceId/pages/:pageId/attachments/presign', { config: { guest: 'edit' } }, presign,
  )
  app.post<{ Params: { pageId: string }; Body: PresignBody }>(
    '/pages/:pageId/attachments/presign', { config: { guest: 'edit' } }, presign,
  )

  app.get<{ Params: { spaceId: string; pageId: string } }>(
    '/spaces/:spaceId/pages/:pageId/attachments',
    async (req) => listAttachments(req.db, app.fga, { pageId: req.params.pageId, userId: req.user.sub }),
  )

  app.post<{ Params: { id: string } }>('/attachments/:id/confirm', { config: { guest: 'edit' } }, async (req) => {
    return confirmAttachment(req.db, app.storageDriver, app.fga, {
      id: req.params.id,
      tenantId: req.tenant.id,
      ...(req.user ? { userId: req.user.sub } : { guest: { shareLinkId: req.guest!.shareLinkId, anonId: req.guest!.anonId } }),
    })
  })

  // Members or view-link guests.
  app.get<{ Params: { id: string } }>('/attachments/:id/download', { config: { guest: 'view' } }, async (req, reply) => {
    const principal = req.user
      ? { subject: `user:${req.user.sub}` }
      : { subject: `share_link:${req.guest!.shareLinkId}`, context: { current_time: new Date().toISOString() } }
    const result = await downloadAttachment(req.db, app.storageDriver, app.fga, { id: req.params.id, ...principal })
    return reply.send(result)
  })

  // Inline proxy, same principals as download. These headers are the XSS boundary.
  app.get<{ Params: { id: string } }>('/attachments/:id/inline', { config: { guest: 'view' } }, async (req, reply) => {
    const principal = req.user
      ? { subject: `user:${req.user.sub}` }
      : { subject: `share_link:${req.guest!.shareLinkId}`, context: { current_time: new Date().toISOString() } }
    const { bytes, contentType, filename } = await inlineAttachment(req.db, app.storageDriver, app.fga, { id: req.params.id, ...principal })
    reply.header('Content-Type', contentType)
    reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(filename)}`)
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', "default-src 'none'; object-src 'none'; script-src 'none'")
    reply.header('Cache-Control', 'private, no-store')
    return reply.send(Buffer.from(bytes))
  })

  app.delete<{ Params: { id: string } }>('/attachments/:id', async (req, reply) => {
    await deleteAttachment(req.db, app.fga, { id: req.params.id, userId: req.user.sub })
    return reply.code(204).send()
  })
}
