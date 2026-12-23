import { randomUUID } from 'node:crypto'
import { requireTenantAdmin } from '@wikistead/authz'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { deprecatedAlias } from '../api-version.js'
import type { OpenFgaClient } from '@openfga/sdk'
import { productName } from '../product-name.js'
import { resolveEntitlements } from '@wikistead/entitlements'
import { isAccentKey, isThemeKey, THEME_AXES, THEME_OPTIONS, type TenantTheme, type ThemeAxis } from '@wikistead/types'
import { auditIfEntitled } from '../audit/sink.js'
import { emit } from '@wikistead/events'
import { registry, withTenantTx, type TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'

// Tenant branding. GET /branding is public (tenant resolved from Host). Name and accent colour are
// available on all plans, while the logo and theme need the branding entitlement. On downgrade the stored
// logo and theme are kept but not served, so upgrading again restores them.
// The logo is uploaded as base64 JSON, so no multipart dependency is needed.
const DISPLAY_NAME_MAX = 64
const LOGO_MAX_BYTES = 512 * 1024
// Raw body limit, checked before parsing: base64 of a 512 KB logo plus JSON overhead.
const LOGO_BODY_LIMIT = 1_000_000

// `whitelabel` follows the branding entitlement: without it, public pages show "Powered by Wikistead".
export interface TenantBranding {
  displayName: string | null; accentKey: string | null; logoUrl: string | null; whitelabel: boolean
  // null when none is stored or the tenant is not entitled.
  theme: TenantTheme | null
  // The deployment's product name, for clients with no tenant display name.
  productName: string
}

// Detect the type from magic bytes, ignoring the client's content type. SVG is excluded: it can carry
// <script>, and the logo is served publicly, so it would be a stored-XSS vector.
function sniffImage(b: Uint8Array): { mime: string; ext: string } | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { mime: 'image/webp', ext: 'webp' }
  return null
}

// logoUrl is a fixed per-origin path, never a URL containing the tenant id.
export async function getTenantBranding(db: TenantDb, plan: string): Promise<TenantBranding> {
  const [row] = await db.sql<{ accent_key: string | null; display_name: string | null; logo_key: string | null; theme: unknown }[]>`
    SELECT accent_key, display_name, logo_key, theme FROM tenant_settings LIMIT 1
  `
  const entitled = resolveEntitlements(plan).branding
  return {
    displayName: row?.display_name ?? null,
    accentKey: row?.accent_key ?? null,
    logoUrl: entitled && row?.logo_key ? '/branding/logo' : null,
    whitelabel: entitled,
    theme: entitled ? storedTheme(row?.theme) : null,
    productName: productName(),
  }
}

// Missing or retired keys fall back to the axis default, so removing an option never breaks a tenant.
// An all-default theme returns null.
export function storedTheme(raw: unknown): TenantTheme | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const src = raw as Record<string, unknown>
  const out = {} as Record<ThemeAxis, string>
  let any = false
  for (const axis of THEME_AXES) {
    const v = src[axis]
    out[axis] = isThemeKey(axis, v) ? v : THEME_OPTIONS[axis][0]
    if (out[axis] !== THEME_OPTIONS[axis][0]) any = true
  }
  return any ? (out as TenantTheme) : null
}

// The audit value is a flat string in axis order, never the object: the ledger hashes `changes` with
// JSON.stringify, and a jsonb round trip reorders object keys, which would read back as tampering.
export function themeAuditValue(t: TenantTheme | null): string | null {
  return t ? THEME_AXES.map((a) => `${a}=${t[a]}`).join(';') : null
}

function requireBrandingEntitlement(plan: string): void {
  if (!resolveEntitlements(plan).branding) {
    throw Object.assign(new Error('branding requires an upgrade'), { statusCode: 403, code: 'upgrade_required' })
  }
}

// Admin and entitlement gated. The storage key is generated server-side (no user filename), and the
// previous object is queued for purge and outlives this request.
export async function setTenantLogo(
  db: TenantDb,
  fga: OpenFgaClient,
  storage: StorageDriver,
  args: { tenantId: string; userId: string; plan: string; dataBase64: string },
): Promise<void> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  requireBrandingEntitlement(args.plan)
  const bytes = Buffer.from(args.dataBase64 ?? '', 'base64')
  if (bytes.length === 0) throw Object.assign(new Error('empty image'), { statusCode: 400 })
  if (bytes.length > LOGO_MAX_BYTES) throw Object.assign(new Error('image too large'), { statusCode: 413 })
  const kind = sniffImage(bytes)
  if (!kind) throw Object.assign(new Error('unsupported image (png, jpeg, webp only)'), { statusCode: 400 })

  const key = `branding/${args.tenantId}/logo-${randomUUID()}.${kind.ext}`
  await storage.putObject(key, bytes, kind.mime)
  // Read the old key with FOR UPDATE so its purge is recorded in the same transaction.
  await db.tx(async (tx) => {
    const [old] = await tx<{ logo_key: string | null }[]>`SELECT logo_key FROM tenant_settings WHERE tenant_id = ${args.tenantId} FOR UPDATE`
    await tx`
      INSERT INTO tenant_settings (tenant_id, logo_key, logo_content_type, updated_at)
      VALUES (${args.tenantId}, ${key}, ${kind.mime}, now())
      ON CONFLICT (tenant_id) DO UPDATE SET logo_key = ${key}, logo_content_type = ${kind.mime}, updated_at = now()
    `
    if (old?.logo_key && old.logo_key !== key) await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'tenant_logo', s3Key: old.logo_key })
  })
  emit({ type: 'tenant.branding_updated', tenantId: args.tenantId, actorId: args.userId })
}

export async function clearTenantLogo(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string },
): Promise<void> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  await db.tx(async (tx) => {
    const [old] = await tx<{ logo_key: string | null }[]>`SELECT logo_key FROM tenant_settings WHERE tenant_id = ${args.tenantId} FOR UPDATE`
    await tx`UPDATE tenant_settings SET logo_key = NULL, logo_content_type = NULL, updated_at = now() WHERE tenant_id = ${args.tenantId}`
    if (old?.logo_key) await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'tenant_logo', s3Key: old.logo_key })
  })
  emit({ type: 'tenant.branding_updated', tenantId: args.tenantId, actorId: args.userId })
}

// JSON Merge Patch over the theme axes: an absent axis is kept, `null` resets it. Needs the branding
// entitlement, except for a patch of only nulls, so a downgraded tenant can still reset its theme.
// Audited in the same transaction.
export async function setTenantTheme(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { tenantId: string; userId: string; plan: string; patch: unknown },
): Promise<TenantTheme | null> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  const patch = args.patch
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('theme must be an object'), { statusCode: 400, code: 'invalid_theme' })
  }
  const entries = Object.entries(patch as Record<string, unknown>)
  for (const [axis, v] of entries) {
    if (!(THEME_AXES as string[]).includes(axis)) throw Object.assign(new Error(`unknown theme axis: ${axis}`), { statusCode: 400, code: 'invalid_theme' })
    if (v !== null && !isThemeKey(axis as ThemeAxis, v)) throw Object.assign(new Error(`unknown ${axis}`), { statusCode: 400, code: 'invalid_theme' })
  }
  if (entries.some(([, v]) => v !== null)) requireBrandingEntitlement(args.plan)

  const to = await db.tx(async (tx) => {
    const [cur] = await tx<{ theme: unknown }[]>`SELECT theme FROM tenant_settings WHERE tenant_id = ${args.tenantId} FOR UPDATE`
    const from = storedTheme(cur?.theme)
    const merged: Record<string, unknown> = { ...(from ?? {}) }
    for (const [axis, v] of entries) merged[axis] = v
    const to = storedTheme(merged)
    await tx`
      INSERT INTO tenant_settings (tenant_id, theme, updated_at)
      VALUES (${args.tenantId}, ${to ? tx.json(to as never) : null}, now())
      ON CONFLICT (tenant_id) DO UPDATE SET theme = EXCLUDED.theme, updated_at = now()
    `
    await auditIfEntitled(tx, { id: args.tenantId, plan: args.plan }, {
      actor: `user:${args.userId}`,
      action: 'tenant.theme_changed',
      target: `tenant:${args.tenantId}`,
      changes: { theme: { from: themeAuditValue(from), to: themeAuditValue(to) } },
    })
    return to
  })
  emit({ type: 'tenant.branding_updated', tenantId: args.tenantId, actorId: args.userId })
  return to
}

// Display name and accent colour: admin only, all plans.
export async function updateTenantBranding(
  db: TenantDb,
  fga: OpenFgaClient,
  // JSON Merge Patch: `undefined` keeps the stored value and `null` clears it.
  args: { tenantId: string; userId: string; plan: string; accentKey: string | null | undefined; displayName: string | null | undefined },
): Promise<void> {
  await requireTenantAdmin(fga, args.userId, args.tenantId)
  if (args.accentKey != null && !isAccentKey(args.accentKey)) {
    throw Object.assign(new Error('unknown accent'), { statusCode: 400 })
  }
  const [current] = await db.sql<{ accent_key: string | null; display_name: string | null }[]>`
    SELECT accent_key, display_name FROM tenant_settings WHERE tenant_id = ${args.tenantId}`
  const accentKey = args.accentKey === undefined ? (current?.accent_key ?? null) : args.accentKey
  const raw = (args.displayName === undefined ? (current?.display_name ?? '') : (args.displayName ?? '')).trim()
  const displayName = raw === '' ? null : raw.slice(0, DISPLAY_NAME_MAX)
  await db.sql`
    INSERT INTO tenant_settings (tenant_id, accent_key, display_name, updated_at)
    VALUES (${args.tenantId}, ${accentKey}, ${displayName}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET accent_key = ${accentKey}, display_name = ${displayName}, updated_at = now()
  `
  emit({ type: 'tenant.branding_updated', tenantId: args.tenantId, actorId: args.userId })
}

/** The logo GET /branding/logo serves, or null when it returns 404 (not entitled or no logo). */
async function publicLogo(sql: TenantDb['sql'], plan: string): Promise<{ key: string; contentType: string | null } | null> {
  if (!resolveEntitlements(plan).branding) return null
  const [row] = await sql<{ logo_key: string | null; logo_content_type: string | null }[]>`
    SELECT logo_key, logo_content_type FROM tenant_settings LIMIT 1
  `
  return row?.logo_key ? { key: row.logo_key, contentType: row.logo_content_type } : null
}

/**
 * Whether the workspace's public logo URL serves an image, checked outside a request on its host. Used
 * by the account host, which lists several workspaces and should not render logo URLs that 404.
 */
export async function publicLogoAvailable(tenantId: string): Promise<boolean> {
  const tenant = await registry.findById(tenantId)
  if (!tenant) return false
  return (await withTenantTx(tenant, (sql) => publicLogo(sql, tenant.plan))) !== null
}

export async function brandingPlugin(app: FastifyInstance) {
  app.get('/branding', { config: { public: true } }, async (req) => getTenantBranding(req.db, req.tenant.plan))

  // Unauthenticated on purpose: the logo is a public asset. No tenant id in the URL, so tenants cannot
  // be enumerated.
  app.get('/branding/logo', { config: { public: true } }, async (req, reply) => {
    const row = await publicLogo(req.db.sql, req.tenant.plan)
    if (!row) return reply.code(404).send()
    const bytes = await app.storageDriver.getObject(row.key)
    return reply
      .header('Content-Type', row.contentType ?? 'application/octet-stream')
      .header('Cache-Control', 'public, max-age=300')
      .send(Buffer.from(bytes))
  })

  // Admin writes live under /admin/*. The /tenant/* paths are deprecated aliases.
  type BrandingBody = { Body: { accentKey?: string | null; displayName?: string | null } }
  const patchBranding = async (req: FastifyRequest<BrandingBody>, reply: FastifyReply) => {
    await updateTenantBranding(req.db, app.fga, {
      tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan,
      accentKey: req.body?.accentKey, displayName: req.body?.displayName,
    })
    return reply.code(204).send()
  }
  type LogoBody = { Body: { data?: string } }
  const postLogo = async (req: FastifyRequest<LogoBody>, reply: FastifyReply) => {
    await setTenantLogo(req.db, app.fga, app.storageDriver, {
      tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan, dataBase64: req.body?.data ?? '',
    })
    return reply.code(204).send()
  }
  const deleteLogo = async (req: FastifyRequest, reply: FastifyReply) => {
    await clearTenantLogo(req.db, app.fga, { tenantId: req.tenant.id, userId: req.user.sub })
    return reply.code(204).send()
  }
  app.patch<BrandingBody>('/admin/branding', patchBranding)
  // No /tenant/* alias for this newer route.
  app.patch<{ Body: unknown }>('/admin/branding/theme', async (req, reply) => {
    const theme = await setTenantTheme(req.db, app.fga, {
      tenantId: req.tenant.id, userId: req.user.sub, plan: req.tenant.plan, patch: req.body,
    })
    return reply.code(200).send({ theme })
  })
  app.post<LogoBody>('/admin/branding/logo', { bodyLimit: LOGO_BODY_LIMIT }, postLogo)
  app.delete('/admin/branding/logo', deleteLogo)
  app.patch<BrandingBody>('/tenant/branding', { preHandler: deprecatedAlias('/admin/branding') }, patchBranding)
  app.post<LogoBody>('/tenant/branding/logo', { bodyLimit: LOGO_BODY_LIMIT, preHandler: deprecatedAlias('/admin/branding/logo') }, postLogo)
  app.delete('/tenant/branding/logo', { preHandler: deprecatedAlias('/admin/branding/logo') }, deleteLogo)
}
