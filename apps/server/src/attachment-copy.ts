// Copying the files a body shows onto a new page.
//
// An attachment row belongs to exactly one page, and deleting that page (or the file from its panel)
// purges the object. A body that merely names another page's attachment id therefore breaks when the
// owner goes. Duplicating a page and creating one from a template copy the body, so they also copy each
// referenced file onto the new page and point the body at the copy.
//
// The copy never widens access: a file is copied only when the creator may view the file's own page,
// which is the same check a download makes. Anything else keeps its reference untouched.
import { randomUUID } from 'node:crypto'
import type { Sql } from 'postgres'
import type { OpenFgaClient } from '@openfga/sdk'
import { check } from '@wikistead/authz'
import type { TenantDb } from './db/index.js'
import type { StorageDriver } from './storage/index.js'
import { makeS3Key } from './storage/driver.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ATTACHMENT_BARE = /wks-attachment:([^)\s?"'<>]+)/g

/** The attachment ids a body references, in order of first appearance. Pure. */
export function referencedAttachmentIds(md: string): string[] {
  const out = new Set<string>()
  for (const m of md.matchAll(ATTACHMENT_BARE)) out.add(m[1]!)
  return [...out]
}

/** Point every reference whose id is in `map` at its copy, and leave every other reference as it is. Pure. */
export function remapAttachmentRefs(md: string, map: ReadonlyMap<string, string>): string {
  if (map.size === 0) return md
  return md.replace(ATTACHMENT_BARE, (whole, id: string) => {
    const to = map.get(id)
    return to ? `wks-attachment:${to}` : whole
  })
}

export interface PlannedCopy {
  fromId: string
  toId: string
  fromKey: string
  filename: string
  contentType: string
  sizeBytes: number | null
  inlineKind: string
}

/**
 * Which referenced files `subject` may copy: confirmed rows of this tenant (RLS hides other tenants'
 * ids) whose own page `subject` may view. Each gets a fresh id now, so the body can be rewritten
 * before the page exists.
 */
export async function planAttachmentCopies(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { subject: string; md: string },
): Promise<PlannedCopy[]> {
  const ids = referencedAttachmentIds(args.md).filter((id) => UUID.test(id))
  if (ids.length === 0) return []
  const rows = await db.sql<{ id: string; page_id: string; filename: string; content_type: string; size_bytes: string | number | null; s3_key: string; inline_kind: string | null }[]>`
    SELECT id, page_id, filename, content_type, size_bytes, s3_key, inline_kind
    FROM attachments WHERE id = ANY(${ids}) AND status = 'confirmed'
  `
  const viewable = new Map<string, boolean>()
  const out: PlannedCopy[] = []
  for (const r of rows) {
    if (!viewable.has(r.page_id)) {
      viewable.set(r.page_id, (await check(fga, args.subject, 'view', { type: 'page', id: r.page_id })) === true)
    }
    if (!viewable.get(r.page_id)) continue
    out.push({
      fromId: r.id, toId: randomUUID(), fromKey: r.s3_key, filename: r.filename, contentType: r.content_type,
      // size_bytes is BIGINT, which the driver returns as a string.
      sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes), inlineKind: r.inline_kind ?? 'none',
    })
  }
  return out
}

/**
 * Copy the planned objects and insert their rows on `pageId`, inside the page's create transaction.
 * Objects are copied first: a rollback leaves only unreferenced objects, which the storage reconciler
 * collects, never a row without its object.
 */
export async function insertAttachmentCopies(
  tx: Sql,
  storage: StorageDriver,
  args: { tenantId: string; pageId: string; copies: PlannedCopy[] },
): Promise<void> {
  for (const c of args.copies) {
    const key = makeS3Key(args.tenantId, args.pageId, c.toId, c.filename)
    await storage.copyObject(c.fromKey, key)
    await tx`
      INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at, inline_kind)
      VALUES (${c.toId}, ${args.tenantId}, ${args.pageId}, ${c.filename}, ${c.contentType}, ${c.sizeBytes}, ${key}, 'confirmed', now(), ${c.inlineKind})
    `
  }
}
