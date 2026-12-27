// "Copy to my workspace": a visitor copies a web-published page into a workspace they can edit, as a draft.
//
//   GET  /public-copy/preview?source=<url>   the source's title, for the confirm screen
//   POST /public-copy  { source, spaceId, lang? }   → { pageId }
//
// The source URL's host is resolved against this deployment's own tenant table and never fetched, so
// there is no SSRF surface. The source must pass the same anonymous gate chain as the public reader
// (public surface on, copy enabled, anonymous `view`, published and not trashed), and every refusal is the
// same 404. Only the published body is copied, and attachments only when their owning page is public
// too. Other references are reduced to their label. The copy is created through `createPage`.
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { fgaClient, checkRelation } from '@wikistead/authz'
import { isKnownLang, type Lang } from '@wikistead/i18n-shared'
import type { Tenant } from '@wikistead/types'
import { withTenantTx } from '../db/index.js'
import type { TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'
import { makeS3Key } from '../storage/driver.js'
import type { SearchDriver } from '../search/index.js'
import type { OpenFgaClient } from '@openfga/sdk'
import { resolveTenantForRequest, tenantPublicEnabled, loadPublicPage } from './public.js'
import { createPage, substituteListSnapshots, confirmListSnapshotForAnon, type ListSnapshot } from './pages.js'
import { bumpRateBucket } from '../rate-limit.js'
import { platformSubjectNamespace } from '../auth/platform-subject-namespace.js'
import { problem, tooManyRequests } from '../problem.js'
import { referencedAttachmentIds } from '../attachment-copy.js'
import { attachmentVisibleToReader } from './attachments.js'

const ANON = 'user:anonymous'

/** Copies per account per hour. A copy reads and writes attachment bytes, so it is limited like an import. */
export const PUBLIC_COPY_MAX_PER_HOUR = 20
const PUBLIC_COPY_WINDOW_S = 3600
/** Previews per account per minute (a title read). */
const PUBLIC_COPY_PREVIEW_MAX_PER_MIN = 60
/** Attachment caps for one copy: count, per file, and in total. Over a cap the reference keeps its label only. */
export const COPY_MAX_ATTACHMENTS = 50
export const COPY_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const COPY_MAX_TOTAL_BYTES = 25 * 1024 * 1024

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Parse a public page address. Only `http(s)://<host>/pub/<pageId>` is accepted, and anything else is null. Pure. */
export function parsePublicSource(raw: unknown): { origin: string; host: string; pageId: string } | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null
  let u: URL
  try { u = new URL(raw) } catch { return null }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.username || u.password) return null
  const m = /^\/pub\/([^/]+)\/?$/.exec(u.pathname)
  if (!m || !PAGE_ID.test(m[1]!)) return null
  return { origin: u.origin, host: u.host.toLowerCase(), pageId: m[1]! }
}

/** Whether visitors may copy this workspace's web-published pages (on unless an admin turned it off). */
export async function publicCopyEnabled(tenantId: string): Promise<boolean> {
  return withTenantTx(tenantId, async (tx) => {
    const [r] = await tx<{ public_copy_enabled: boolean }[]>`SELECT public_copy_enabled FROM tenant_settings WHERE tenant_id = ${tenantId}`
    return r?.public_copy_enabled !== false
  }) as Promise<boolean>
}

/**
 * Where a signed-out visitor starts "Copy to my workspace": the account issuer's central sign-in when the
 * platform connection is the account issuer, otherwise null (they sign in to the page's own workspace).
 */
export function accountSignInUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (platformSubjectNamespace(env) === null || !env.PLATFORM_OIDC_ISSUER) return null
  try {
    const u = new URL(env.PLATFORM_OIDC_ISSUER)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    return `${u.origin}/accounts/signin`
  } catch {
    return null
  }
}

interface CopySource { tenant: Tenant; page: { id: string; title: string; content: string }; origin: string }

/** The source gate: the anonymous public chain plus the source workspace's copy switch. Null on every refusal. */
export async function resolvePublicCopySource(rawSource: unknown): Promise<CopySource | null> {
  const parsed = parsePublicSource(rawSource)
  if (!parsed) return null
  const tenant = await resolveTenantForRequest(parsed.host)
  if (!tenant) return null
  if (!(await tenantPublicEnabled(tenant.id))) return null
  if (!(await publicCopyEnabled(tenant.id))) return null
  if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: parsed.pageId }))) return null
  const row = await loadPublicPage(tenant.id, parsed.pageId)
  if (!row) return null
  const baked = row.published_query_snapshot ? (JSON.parse(row.published_query_snapshot) as ListSnapshot) : null
  const snapshot = await withTenantTx(tenant.id, (tx) => confirmListSnapshotForAnon(tx, fgaClient, baked))
  return { tenant, page: { id: row.id, title: row.title, content: substituteListSnapshots(row.published_md ?? '', snapshot) }, origin: parsed.origin }
}

// [label](wks-attachment:<id>[?query]) and ![alt](wks-attachment:<id>[?query]), the two shapes the editor writes.
const ATTACHMENT_LINK = /(!?)\[([^\]]*)\]\(wks-attachment:([^)\s?]+)([^)\s]*)\)/g
const ATTACHMENT_BARE = /wks-attachment:([^)\s?"'<>]+)/g

export { referencedAttachmentIds }

/**
 * Rewrite a body's attachment references: an id in `map` points at its copy. Any other link keeps only its label text
 * (an image's alt), and any other bare reference loses its id. Pure.
 */
export function rewriteAttachmentRefs(md: string, map: ReadonlyMap<string, string>): string {
  const linked = md.replace(ATTACHMENT_LINK, (whole, bang: string, label: string, id: string, query: string) => {
    const to = map.get(id)
    return to ? `${bang}[${label}](wks-attachment:${to}${query})` : label
  })
  const copies = new Set(map.values()) // the first pass already pointed these at their copies
  return linked.replace(ATTACHMENT_BARE, (whole, id: string) => {
    if (copies.has(id)) return whole
    const to = map.get(id)
    return to ? `wks-attachment:${to}` : '#'
  })
}

// Entries other than en/ja are machine translations, not yet reviewed by a native speaker.
const SOURCE_NOTE: Record<Lang, string> = {
  ja: 'コピー元',
  en: 'Copied from',
  de: 'Kopiert von',
  fr: 'Copié depuis',
  es: 'Copiado de',
  it: 'Copiato da',
  nl: 'Gekopieerd van',
  'pt-BR': 'Copiado de',
  ru: 'Скопировано из',
  uk: 'Скопійовано з',
  'zh-Hans': '复制自',
  ko: '복사한 곳',
}

/** The source note appended to the copy: a rule, then "<label>: [title](address)". Pure. */
export function sourceNote(lang: Lang, title: string, address: string): string {
  const text = (title.trim() || address).replace(/[\\[\]]/g, (c) => `\\${c}`)
  const sep = lang === 'ja' || lang === 'zh-Hans' ? '：' : ': '
  return `\n\n---\n\n${SOURCE_NOTE[lang]}${sep}[${text}](${address})\n`
}

interface CopiedAttachment { oldId: string; newId: string; filename: string; contentType: string; sizeBytes: number; inlineKind: string; bytes: Uint8Array }

// Read the bytes of every referenced attachment that is itself public, within the caps. The owning page
// is checked independently: a public page may reference an attachment on a member-only page.
async function collectPublicAttachments(storage: StorageDriver, sourceTenantId: string, ids: string[]): Promise<CopiedAttachment[]> {
  const out: CopiedAttachment[] = []
  let total = 0
  for (const id of ids.slice(0, COPY_MAX_ATTACHMENTS)) {
    if (!UUID.test(id)) continue
    const [row] = await (withTenantTx(sourceTenantId, async (tx) => tx<{
      id: string; page_id: string; filename: string; content_type: string; size_bytes: string | number | null; s3_key: string; status: string; inline_kind: string | null
    }[]>`SELECT id, page_id, filename, content_type, size_bytes, s3_key, status, inline_kind FROM attachments WHERE id = ${id}`) as Promise<{
      id: string; page_id: string; filename: string; content_type: string; size_bytes: string | number | null; s3_key: string; status: string; inline_kind: string | null
    }[]>)
    if (!row || row.status !== 'confirmed') continue
    if (!(await checkRelation(fgaClient, ANON, 'view', { type: 'page', id: row.page_id }))) continue
    if (!(await loadPublicPage(sourceTenantId, row.page_id))) continue
    // The download gate, as an anonymous reader: a copy never carries a file a visitor cannot download.
    if (!(await (withTenantTx(sourceTenantId, (tx) =>
      attachmentVisibleToReader({ sql: tx }, fgaClient, { attachmentId: row.id, pageId: row.page_id, subject: ANON })) as Promise<boolean>))) continue
    const size = Number(row.size_bytes ?? 0)
    if (size <= 0 || size > COPY_MAX_ATTACHMENT_BYTES || total + size > COPY_MAX_TOTAL_BYTES) continue
    const bytes = await storage.getObject(row.s3_key)
    total += bytes.byteLength
    out.push({ oldId: row.id, newId: randomUUID(), filename: row.filename, contentType: row.content_type, sizeBytes: bytes.byteLength, inlineKind: row.inline_kind ?? 'none', bytes })
  }
  return out
}

export async function copyPublicPage(
  db: TenantDb,
  fga: OpenFgaClient,
  search: SearchDriver,
  storage: StorageDriver,
  args: { tenantId: string; plan: string; userId: string; spaceId: string; source: unknown; lang?: unknown },
): Promise<{ pageId: string }> {
  const src = await resolvePublicCopySource(args.source)
  if (!src) throw Object.assign(new Error('not found'), { statusCode: 404, code: 'not_found' })
  const lang: Lang = typeof args.lang === 'string' && isKnownLang(args.lang) ? args.lang : 'en'
  const copied = await collectPublicAttachments(storage, src.tenant.id, referencedAttachmentIds(src.page.content))
  const map = new Map(copied.map((a) => [a.oldId, a.newId]))
  const body = rewriteAttachmentRefs(src.page.content, map) + sourceNote(lang, src.page.title, `${src.origin}/pub/${src.page.id}`)
  const page = await createPage(db, fga, search, {
    tenantId: args.tenantId, spaceId: args.spaceId, userId: args.userId, plan: args.plan,
    title: src.page.title, seedMarkdown: body,
    // Rows are inserted in the create transaction, so a throw rolls them back with the page. Objects are
    // written first: a rollback leaves only unreferenced objects, which the storage sweep collects.
    onCreatedInTx: async (tx, pageId) => {
      for (const a of copied) {
        const key = makeS3Key(args.tenantId, pageId, a.newId, a.filename)
        await storage.putObject(key, a.bytes, a.contentType)
        await tx`
          INSERT INTO attachments (id, tenant_id, page_id, filename, content_type, size_bytes, s3_key, status, confirmed_at, inline_kind)
          VALUES (${a.newId}, ${args.tenantId}, ${pageId}, ${a.filename}, ${a.contentType}, ${a.sizeBytes}, ${key}, 'confirmed', now(), ${a.inlineKind})
        `
      }
    },
  })
  return { pageId: page.id }
}

export async function publicCopyPlugin(app: FastifyInstance) {
  // Signed-in members only: no `config: { guest }` (a share-link guest is refused by the auth hook), no `public`.
  app.get<{ Querystring: { source?: string } }>('/public-copy/preview', async (req, reply) => {
    if (!(await bumpRateBucket(app.valkey, `rl:pubcopy:preview:${req.user.sub}`, PUBLIC_COPY_PREVIEW_MAX_PER_MIN, 60))) {
      return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: 60 })
    }
    const src = await resolvePublicCopySource(req.query?.source)
    if (!src) return problem(reply, 404, 'not_found', 'not found')
    reply.header('cache-control', 'no-store')
    return { title: src.page.title, address: `${src.origin}/pub/${src.page.id}` }
  })

  app.post<{ Body: { source?: string; spaceId?: string; lang?: string } }>('/public-copy', async (req, reply) => {
    if (typeof req.body?.spaceId !== 'string' || !req.body.spaceId) return problem(reply, 400, 'bad_request', 'spaceId is required')
    if (!(await bumpRateBucket(app.valkey, `rl:pubcopy:${req.user.sub}`, PUBLIC_COPY_MAX_PER_HOUR, PUBLIC_COPY_WINDOW_S))) {
      return tooManyRequests(reply, { code: 'rate_limited', retryAfterS: PUBLIC_COPY_WINDOW_S })
    }
    const out = await copyPublicPage(req.db, app.fga, app.searchDriver, app.storageDriver, {
      tenantId: req.tenant.id, plan: req.tenant.plan, userId: req.user.sub, spaceId: req.body.spaceId, source: req.body.source, lang: req.body.lang,
    })
    return reply.code(201).send(out)
  })
}
