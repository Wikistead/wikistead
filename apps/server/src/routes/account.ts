import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { TenantDb } from '../db/index.js'
import type { StorageDriver } from '../storage/index.js'
import { enqueueStoragePurge } from '../storage/purge-outbox.js'
import { isSpaceCreator } from '@wikistead/authz'
// Option sets come from settings-catalog, which also generates the settings reference docs.
import { isKnownLang } from '../locale.js'
import { KEYMAP_MODES, normalizeDisplayModePref, VIM_CLIPBOARD_MODES, LANGS, REMAPPABLE_COMMANDS, RESERVED_KEYS, validateEditorChrome, type KeymapMode, type DisplayModePref, type VimClipboardMode, type Lang, type EditorChromeVisibility } from '../settings-catalog.js'
export type { KeymapMode, DisplayModePref, EditorChromeVisibility, Lang }

// Personal account settings. Every read and write is keyed to the caller's own member row (plus
// tenant RLS), so no FGA check is involved. Guests have no member row and never reach these routes.

const AVATAR_MAX_BYTES = 512 * 1024
// Limits the raw JSON body before parsing. Fits a 512 KB image as base64 plus JSON overhead.
const AVATAR_BODY_LIMIT = 1_000_000
// Content type comes from magic bytes, whatever the client claims. SVG is excluded: avatars are public, and an SVG
// could carry script (stored XSS).
function sniffImage(b: Uint8Array): { mime: string; ext: string } | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: 'image/png', ext: 'png' }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return { mime: 'image/webp', ext: 'webp' }
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { mime: 'image/gif', ext: 'gif' }
  return null
}

// Server-side keybinding validation: known command ids, non-empty values, no browser-reserved keys,
// no duplicates.
export function validateKeybindings(kb: Record<string, string>): void {
  const seen = new Set<string>()
  for (const [cmd, key] of Object.entries(kb)) {
    if (!REMAPPABLE_COMMANDS.includes(cmd)) throw Object.assign(new Error(`unknown command: ${cmd}`), { statusCode: 400 })
    const norm = typeof key === 'string' ? key.trim() : ''
    if (!norm) throw Object.assign(new Error(`empty key for ${cmd}`), { statusCode: 400 })
    if (RESERVED_KEYS.includes(norm)) throw Object.assign(new Error(`reserved key: ${norm}`), { statusCode: 400 })
    if (seen.has(norm)) throw Object.assign(new Error(`duplicate key: ${norm}`), { statusCode: 400 })
    seen.add(norm)
  }
}

export interface AccountSettings {
  displayName: string | null          // effective: override ?? OIDC ?? null
  oidcDisplayName: string | null      // the IdP value (for the "reset to IdP name" label)
  displayNameOverride: string | null  // the user's override (null = using OIDC)
  // Informational only. Use canOverrideDisplayName to decide editability.
  identitySource: string
  // True only for a 'local' member with no linked identity provider.
  canOverrideDisplayName: boolean
  editorKeymap: KeymapMode            // startup-mode preference (keymap)
  editorDisplayMode: DisplayModePref  // startup display mode (live | source | local)
  editorHideMarks: boolean            // hide Markdown marks in Live mode
  editorVimClipboard: VimClipboardMode // vim ⇄ OS clipboard mode ('off' = pure vim)
  keybindings: Record<string, string> // commandId → chord override ({} = defaults)
  hasAvatar: boolean                  // an uploaded avatar exists (else OIDC/initials)
  // null = never set (all shown).
  editorChrome: EditorChromeVisibility | null
  // null = onboarding not yet shown, and the client shows it once.
  onboardingCompletedAt: string | null
  // notificationsEnabled=false turns all notifications off. defaultEventMask applies to watches with
  // an empty mask ([] = all types). These only narrow what is sent, never what may be seen.
  notificationsEnabled: boolean
  defaultEventMask: string[]
  // Both are subject to notificationsEnabled. Immediate mail defaults on, digest off.
  emailImmediate: boolean
  emailDigest: boolean
  // Watch pages this member creates or edits. Default on.
  autoWatch: boolean
  // Email language. null falls back to the tenant default, then English (see locale.ts). Not the UI
  // language, which follows the browser.
  language: Lang | null
  // The UI language the app last reported. Used for mail only after `language` and the workspace default.
  uiLanguage: Lang | null
}

export async function getAccountSettings(db: TenantDb, args: { subject: string }): Promise<AccountSettings> {
  const [m] = await db.sql<[{ display_name: string | null; display_name_override: string | null; avatar_image_key: string | null; editor_keymap: string | null; editor_display_mode: string | null; editor_hide_marks: boolean | null; editor_vim_clipboard: string | null; keybindings: unknown; editor_chrome: unknown; onboarding_completed_at: Date | string | null; notifications_enabled: boolean | null; default_event_mask: string[] | null; email_immediate: boolean | null; email_digest: boolean | null; auto_watch: boolean | null; identity_source: string; locale: string | null; ui_locale: string | null }?]>`
    SELECT display_name, display_name_override, avatar_image_key, editor_keymap, editor_display_mode, editor_hide_marks, editor_vim_clipboard, keybindings, editor_chrome, onboarding_completed_at, notifications_enabled, default_event_mask, email_immediate, email_digest, auto_watch, identity_source, locale, ui_locale
    FROM members WHERE sub = ${args.subject} LIMIT 1`
  if (!m) throw Object.assign(new Error('no member row'), { statusCode: 404 })
  // The driver may return JSONB as a raw JSON string.
  const kb = m.keybindings == null ? {} : typeof m.keybindings === 'string' ? JSON.parse(m.keybindings) : m.keybindings
  const chromeRaw = m.editor_chrome == null ? null : typeof m.editor_chrome === 'string' ? JSON.parse(m.editor_chrome) : m.editor_chrome
  // Same condition as the write check in updateAccountSettings.
  const [linked] = await db.sql<[{ one: number }?]>`SELECT 1 AS one FROM member_identities WHERE member_sub = ${args.subject}`
  // Normalise the legacy 'wysiwyg' value (Live with marks hidden), which older servers may still write
  // during a rolling upgrade.
  const dm = normalizeDisplayModePref(m.editor_display_mode)
  return {
    displayName: m.display_name_override ?? m.display_name ?? null,
    oidcDisplayName: m.display_name ?? null,
    displayNameOverride: m.display_name_override ?? null,
    identitySource: m.identity_source ?? 'oidc',
    canOverrideDisplayName: m.identity_source === 'local' && !linked,
    editorKeymap: (KEYMAP_MODES as string[]).includes(m.editor_keymap ?? '') ? (m.editor_keymap as KeymapMode) : 'local',
    editorDisplayMode: dm?.mode ?? 'local',
    editorHideMarks: dm?.hideMarks === true || m.editor_hide_marks === true,
    editorVimClipboard: (VIM_CLIPBOARD_MODES as string[]).includes(m.editor_vim_clipboard ?? '') ? (m.editor_vim_clipboard as VimClipboardMode) : 'off',
    keybindings: kb as Record<string, string>,
    hasAvatar: !!m.avatar_image_key,
    editorChrome: chromeRaw as EditorChromeVisibility | null,
    onboardingCompletedAt: m.onboarding_completed_at == null ? null : new Date(m.onboarding_completed_at).toISOString(),
    notificationsEnabled: m.notifications_enabled ?? true,
    defaultEventMask: m.default_event_mask ?? [],
    emailImmediate: m.email_immediate ?? true,
    emailDigest: m.email_digest ?? false,
    autoWatch: m.auto_watch ?? true,
    language: (LANGS as readonly string[]).includes(m.locale ?? '') ? (m.locale as Lang) : null,
    uiLanguage: isKnownLang(m.ui_locale) ? m.ui_locale : null,
  }
}

// Activity heatmap: per-day counts of the caller's own revisions and comments over the last 12 months.
// The subject is always the session's own sub, so another member's activity cannot be requested.
// `day` is 'YYYY-MM-DD' in the caller's time zone, and `count` is edits + comments.
export interface ActivityDay { day: string; count: number; edits: number; comments: number }

// An unknown IANA zone would make `AT TIME ZONE` throw, so fall back to UTC. (It is a bound
// parameter either way.)
function safeTimeZone(tz: string | undefined): string {
  if (!tz) return 'UTC'
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz } catch { return 'UTC' }
}

export async function getMyActivity(db: TenantDb, args: { subject: string; tz?: string }): Promise<{ tz: string; days: ActivityDay[] }> {
  const tz = safeTimeZone(args.tz)
  // Days are bucketed in the member's time zone. Deleted comments are excluded. The subject
  // predicates are what keep this limited to the caller's own activity.
  const rows = await db.sql<{ day: string; count: number; edits: number; comments: number }[]>`
    SELECT day, count(*)::int AS count,
           (count(*) FILTER (WHERE kind = 'edit'))::int AS edits,
           (count(*) FILTER (WHERE kind = 'comment'))::int AS comments
    FROM (
      SELECT to_char((created_at AT TIME ZONE ${tz})::date, 'YYYY-MM-DD') AS day, kind
      FROM (
        SELECT created_at, 'edit' AS kind FROM revisions WHERE created_by = ${'user:' + args.subject}
        UNION ALL
        SELECT created_at, 'comment' AS kind FROM comments WHERE author_sub = ${args.subject} AND deleted_at IS NULL
      ) events
      WHERE created_at >= now() - interval '12 months'
    ) bucketed
    GROUP BY day
    ORDER BY day`
  return { tz, days: rows.map((r) => ({ day: r.day, count: Number(r.count), edits: Number(r.edits), comments: Number(r.comments) })) }
}

// Update the caller's own settings. Only provided fields change. A blank displayNameOverride clears
// it. Sign-in only writes display_name, so the override survives re-login.
export async function updateAccountSettings(
  db: TenantDb,
  args: { subject: string; displayNameOverride?: string | null; editorKeymap?: string; editorDisplayMode?: string; editorHideMarks?: boolean; editorVimClipboard?: string; keybindings?: Record<string, string>; editorChrome?: unknown; onboardingCompleted?: boolean; notificationsEnabled?: boolean; defaultEventMask?: string[]; emailImmediate?: boolean; emailDigest?: boolean; autoWatch?: boolean; language?: string | null; uiLanguage?: string },
): Promise<AccountSettings> {
  if (args.editorKeymap !== undefined && !(KEYMAP_MODES as string[]).includes(args.editorKeymap)) {
    throw Object.assign(new Error('invalid keymap'), { statusCode: 400 })
  }
  // Older clients may still send 'wysiwyg', which is accepted as Live with marks hidden.
  const displayMode = args.editorDisplayMode === undefined ? undefined : normalizeDisplayModePref(args.editorDisplayMode)
  if (displayMode === null) {
    throw Object.assign(new Error('invalid display mode'), { statusCode: 400 })
  }
  if (args.editorHideMarks !== undefined && typeof args.editorHideMarks !== 'boolean') {
    throw Object.assign(new Error('invalid editorHideMarks'), { statusCode: 400 })
  }
  if (args.editorVimClipboard !== undefined && !(VIM_CLIPBOARD_MODES as string[]).includes(args.editorVimClipboard)) {
    throw Object.assign(new Error('invalid vim clipboard mode'), { statusCode: 400 })
  }
  // null clears the language, falling back to the tenant default.
  if (args.language !== undefined && args.language !== null && !(LANGS as readonly string[]).includes(args.language)) {
    throw Object.assign(new Error('invalid language'), { statusCode: 400 })
  }
  if (args.uiLanguage !== undefined && !isKnownLang(args.uiLanguage)) throw Object.assign(new Error('invalid uiLanguage'), { statusCode: 400 })
  if (args.keybindings !== undefined) validateKeybindings(args.keybindings)
  // null resets to defaults.
  const chrome = args.editorChrome === undefined ? undefined : args.editorChrome === null ? null : validateEditorChrome(args.editorChrome)
  // One-way: onboarding can be marked complete but not cleared.
  if (args.onboardingCompleted !== undefined && args.onboardingCompleted !== true) {
    throw Object.assign(new Error('invalid onboardingCompleted'), { statusCode: 400 })
  }
  if (args.displayNameOverride !== undefined) {
    // Names asserted by an identity provider cannot be overridden (prevents impersonation). Only
    // 'local' members may set one, so new identity sources default to refused. A local member who has
    // since linked a provider is refused too, since sign-in through that provider sets their name.
    const [src] = await db.sql<[{ identity_source: string }?]>`SELECT identity_source FROM members WHERE sub = ${args.subject}`
    const [linked] = await db.sql<[{ one: number }?]>`SELECT 1 AS one FROM member_identities WHERE member_sub = ${args.subject}`
    if (src?.identity_source !== 'local' || linked) {
      throw Object.assign(new Error('your display name is managed by your identity provider'), { statusCode: 403 })
    }
    const v = args.displayNameOverride?.trim() ? args.displayNameOverride.trim() : null
    await db.sql`UPDATE members SET display_name_override = ${v}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.editorKeymap !== undefined) {
    await db.sql`UPDATE members SET editor_keymap = ${args.editorKeymap}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (displayMode !== undefined) {
    await db.sql`UPDATE members SET editor_display_mode = ${displayMode.mode}, updated_at = now() WHERE sub = ${args.subject}`
  }
  // An explicit editorHideMarks wins over the one implied by a legacy 'wysiwyg'.
  const hideMarks = args.editorHideMarks ?? displayMode?.hideMarks
  if (hideMarks !== undefined) {
    await db.sql`UPDATE members SET editor_hide_marks = ${hideMarks}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.editorVimClipboard !== undefined) {
    await db.sql`UPDATE members SET editor_vim_clipboard = ${args.editorVimClipboard}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.language !== undefined) {
    await db.sql`UPDATE members SET locale = ${args.language}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.uiLanguage !== undefined) {
    await db.sql`UPDATE members SET ui_locale = ${args.uiLanguage} WHERE sub = ${args.subject}`
  }
  if (args.keybindings !== undefined) {
    await db.sql`UPDATE members SET keybindings = ${JSON.stringify(args.keybindings)}::jsonb, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (chrome !== undefined) {
    await db.sql`UPDATE members SET editor_chrome = ${chrome === null ? null : JSON.stringify(chrome)}::jsonb, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.onboardingCompleted === true) {
    await db.sql`UPDATE members SET onboarding_completed_at = COALESCE(onboarding_completed_at, now()), updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.emailImmediate !== undefined) {
    if (typeof args.emailImmediate !== 'boolean') throw Object.assign(new Error('invalid emailImmediate'), { statusCode: 400 })
    await db.sql`UPDATE members SET email_immediate = ${args.emailImmediate}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.emailDigest !== undefined) {
    if (typeof args.emailDigest !== 'boolean') throw Object.assign(new Error('invalid emailDigest'), { statusCode: 400 })
    await db.sql`UPDATE members SET email_digest = ${args.emailDigest}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.autoWatch !== undefined) {
    if (typeof args.autoWatch !== 'boolean') throw Object.assign(new Error('invalid autoWatch'), { statusCode: 400 })
    await db.sql`UPDATE members SET auto_watch = ${args.autoWatch}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.notificationsEnabled !== undefined) {
    if (typeof args.notificationsEnabled !== 'boolean') throw Object.assign(new Error('invalid notificationsEnabled'), { statusCode: 400 })
    await db.sql`UPDATE members SET notifications_enabled = ${args.notificationsEnabled}, updated_at = now() WHERE sub = ${args.subject}`
  }
  if (args.defaultEventMask !== undefined) {
    if (!Array.isArray(args.defaultEventMask)) throw Object.assign(new Error('invalid defaultEventMask'), { statusCode: 400 })
    const mask = args.defaultEventMask.map(String).slice(0, 32)
    await db.sql`UPDATE members SET default_event_mask = ${mask}::text[], updated_at = now() WHERE sub = ${args.subject}`
  }
  return getAccountSettings(db, { subject: args.subject })
}

// Upload the caller's avatar (same approach as setSpaceIconImage): base64 in, magic-byte sniff,
// size cap, stored under a server-generated key.
export async function setAvatar(
  db: TenantDb,
  storage: StorageDriver,
  args: { tenantId: string; subject: string; dataBase64: string },
): Promise<void> {
  const bytes = Buffer.from(args.dataBase64 ?? '', 'base64')
  if (bytes.length === 0) throw Object.assign(new Error('empty image'), { statusCode: 400 })
  if (bytes.length > AVATAR_MAX_BYTES) throw Object.assign(new Error('image too large'), { statusCode: 413, code: 'image_too_large' })
  const kind = sniffImage(bytes)
  if (!kind) throw Object.assign(new Error('unsupported image (png, jpeg, webp, gif only)'), { statusCode: 400, code: 'unsupported_image' })

  const key = `avatars/${randomUUID()}.${kind.ext}`
  await storage.putObject(key, bytes, kind.mime)
  // Read the old key `FOR UPDATE` and queue its purge in the same transaction, so concurrent
  // replacements never leave an untracked key. The old object waits out the purge grace period,
  // since a database restore may still reference it.
  const replaced = await db.tx(async (tx) => {
    const [old] = await tx<[{ avatar_image_key: string | null }?]>`SELECT avatar_image_key FROM members WHERE sub = ${args.subject} FOR UPDATE`
    if (!old) return false
    await tx`UPDATE members SET avatar_image_key = ${key}, avatar_image_content_type = ${kind.mime}, updated_at = now() WHERE sub = ${args.subject}`
    if (old.avatar_image_key && old.avatar_image_key !== key) await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'member_avatar', s3Key: old.avatar_image_key })
    return true
  })
  // No member row: the new object was never referenced, so it can be deleted immediately.
  if (!replaced) { await storage.deleteObject(key).catch(() => {}); throw Object.assign(new Error('no member row'), { statusCode: 404 }) }
}

export async function clearAvatar(db: TenantDb, args: { tenantId: string; subject: string }): Promise<void> {
  await db.tx(async (tx) => {
    const [old] = await tx<[{ avatar_image_key: string | null }?]>`SELECT avatar_image_key FROM members WHERE sub = ${args.subject} FOR UPDATE`
    await tx`UPDATE members SET avatar_image_key = NULL, avatar_image_content_type = NULL, updated_at = now() WHERE sub = ${args.subject}`
    if (old?.avatar_image_key) await enqueueStoragePurge(tx, { tenantId: args.tenantId, kind: 'member_avatar', s3Key: old.avatar_image_key })
  })
}

// The caller's own capabilities, so the UI can hide actions that would be refused. The server still
// enforces them. A separate function so the refused case can be tested directly.
export interface MyCapabilities { canCreateSpaces: boolean }
export async function resolveCapabilities(
  fga: Parameters<typeof isSpaceCreator>[0],
  args: { subject: string; tenantId: string },
): Promise<MyCapabilities> {
  return { canCreateSpaces: await isSpaceCreator(fga, args.subject, args.tenantId) }
}

export async function accountPlugin(app: FastifyInstance) {
  // All routes here require a member (the default guard rejects guests and anonymous requests).
  app.get('/me/settings', async (req) => getAccountSettings(req.db, { subject: req.user.sub }))

  app.get('/me/capabilities', async (req) => resolveCapabilities(app.fga, { subject: req.user.sub, tenantId: req.tenant.id }))

  // `tz` only sets day boundaries. The subject is always the caller.
  app.get<{ Querystring: { tz?: string } }>('/me/activity', async (req) => getMyActivity(req.db, { subject: req.user.sub, tz: req.query?.tz }))

  app.patch<{ Body: { displayNameOverride?: string | null; editorKeymap?: string; editorDisplayMode?: string; editorHideMarks?: boolean; editorVimClipboard?: string; keybindings?: Record<string, string>; editorChrome?: unknown; onboardingCompleted?: boolean; notificationsEnabled?: boolean; defaultEventMask?: string[]; emailImmediate?: boolean; emailDigest?: boolean; autoWatch?: boolean; language?: string | null; uiLanguage?: string } }>('/me/settings', async (req) =>
    // Forward every declared field: they are all optional, so the compiler will not catch one that is
    // dropped. account-settings-wiring.test.ts checks this.
    updateAccountSettings(req.db, { subject: req.user.sub, displayNameOverride: req.body?.displayNameOverride, editorKeymap: req.body?.editorKeymap, editorDisplayMode: req.body?.editorDisplayMode, editorHideMarks: req.body?.editorHideMarks, editorVimClipboard: req.body?.editorVimClipboard, keybindings: req.body?.keybindings, editorChrome: req.body?.editorChrome, onboardingCompleted: req.body?.onboardingCompleted, notificationsEnabled: req.body?.notificationsEnabled, defaultEventMask: req.body?.defaultEventMask, emailImmediate: req.body?.emailImmediate, emailDigest: req.body?.emailDigest, autoWatch: req.body?.autoWatch, language: req.body?.language, uiLanguage: req.body?.uiLanguage }),
  )

  app.put<{ Body: { data?: string } }>('/me/avatar', { bodyLimit: AVATAR_BODY_LIMIT }, async (req, reply) => {
    await setAvatar(req.db, app.storageDriver, { tenantId: req.tenant.id, subject: req.user.sub, dataBase64: req.body?.data ?? '' })
    return reply.code(204).send()
  })

  app.delete('/me/avatar', async (req, reply) => {
    await clearAvatar(req.db, { tenantId: req.tenant.id, subject: req.user.sub })
    return reply.code(204).send()
  })

  // Public avatar bytes, served without auth so <img> tags can load them. RLS scopes the query to the
  // Host-resolved tenant, so a sub from another tenant is 404.
  app.get<{ Params: { sub: string } }>('/members/:sub/avatar-image', { config: { public: true } }, async (req, reply) => {
    const [row] = await req.db.sql<[{ avatar_image_key: string | null; avatar_image_content_type: string | null }?]>`
      SELECT avatar_image_key, avatar_image_content_type FROM members WHERE sub = ${req.params.sub} LIMIT 1`
    if (!row?.avatar_image_key) return reply.code(404).send()
    const bytes = await app.storageDriver.getObject(row.avatar_image_key)
    return reply
      .header('Content-Type', row.avatar_image_content_type ?? 'application/octet-stream')
      .header('Cache-Control', 'public, max-age=300')
      .send(Buffer.from(bytes))
  })
}
