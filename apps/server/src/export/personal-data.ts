// "Download my data": builds the archive of a member's own data in one workspace. Read-only, and the
// subject always comes from the request row, which the route took from the session.
//
//   profile (.json)          own row and settings, sign-in methods (kinds and dates only), sessions,
//                            API key names and dates, watches, notification settings
//   contributions (.json)    pages they created and comments they wrote
//   pages/<name>/index.md    Markdown of the pages they created, with images
//   README.txt               what is in the archive
//
// Queries name their columns, so a credential column added later isn't exported by default. No password
// hashes, TOTP secrets, passkey keys, API key hashes, session ids, recovery codes or share tokens.
// Pages and comments are included only while the member can still view the page. Other members' names
// and emails never appear.
import { zipSync, strToU8 } from 'fflate'
import type { OpenFgaClient } from '@openfga/sdk'
import type IORedis from 'ioredis'
import type { Tenant } from '@wikistead/types'
import { check } from '@wikistead/authz'
import { withTenantTx } from '../db/with-tenant.js'
import type { StorageDriver } from '../storage/index.js'
import { decodeYdocContent } from '../ydoc-content.js'
import { listMemberSessions } from '../auth/session.js'
import { bundlePages, safeSegment, ExportTooLargeError, MAX_EXPORT_BYTES, type TreePage } from './index.js'

export const PERSONAL_EXPORT_FORMAT_VERSION = 1

/** Rows read per export, so one runaway author cannot make a single job unbounded. */
export const PERSONAL_EXPORT_MAX_PAGES = 5000
export const PERSONAL_EXPORT_MAX_COMMENTS = 20000

export interface PersonalDataDeps { fga: OpenFgaClient; valkey: IORedis; storage: StorageDriver }
export interface PersonalDataResult { body: Uint8Array; pages: number; comments: number }

const iso = (d: Date | string | number | null | undefined): string | null => (d == null ? null : new Date(d).toISOString())

export async function buildPersonalDataArchive(tenant: Tenant, sub: string, deps: PersonalDataDeps): Promise<PersonalDataResult> {
  const user = `user:${sub}`
  const canView = (type: 'page' | 'space', id: string) => check(deps.fga, user, 'view', { type, id })
  const files: Record<string, Uint8Array> = {}
  const budget = { used: 0 }

  const { profile, pageRows, commentRows, watchRows } = await withTenantTx(tenant, async (sql) => {
    const [m] = await sql<Record<string, unknown>[]>`
      SELECT sub, email, display_name, display_name_override, role, picture_url, locale, ui_locale,
             avatar_image_content_type IS NOT NULL AS has_avatar,
             editor_keymap, editor_display_mode, editor_hide_marks, editor_vim_clipboard, editor_chrome, keybindings,
             onboarding_completed_at, notifications_enabled, default_event_mask, email_immediate, email_digest, created_at
      FROM members WHERE sub = ${sub}`
    if (!m) throw new Error('personal export: the member is gone')

    const [password] = await sql<{ created_at: Date; updated_at: Date }[]>`
      SELECT created_at, updated_at FROM local_credentials WHERE member_sub = ${sub}`
    const factors = await sql<{ kind: string; label: string | null; created_at: Date; confirmed_at: Date | null; last_used_at: Date | null }[]>`
      SELECT kind, label, created_at, confirmed_at, last_used_at FROM member_factors WHERE member_sub = ${sub} ORDER BY created_at`
    const links = await sql<{ connection_id: string; created_at: Date }[]>`
      SELECT connection_id, created_at FROM member_identities WHERE member_sub = ${sub} ORDER BY created_at`
    const keys = await sql<{ name: string; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }[]>`
      SELECT name, created_at, last_used_at, revoked_at FROM api_keys WHERE owner_user_id = ${sub} ORDER BY created_at`
    const watchRows = await sql<{ resource_type: 'page' | 'space'; resource_id: string; created_at: Date }[]>`
      SELECT resource_type, resource_id, created_at FROM watches WHERE member_sub = ${sub} ORDER BY created_at`

    const pageRows = await sql<{ id: string; title: string | null; created_at: Date; updated_at: Date; published_md: string | null; ydoc: Buffer | null }[]>`
      SELECT id, title, created_at, updated_at, published_md, ydoc FROM pages
      WHERE created_by = ${sub} AND deleted_at IS NULL
      ORDER BY created_at DESC, id LIMIT ${PERSONAL_EXPORT_MAX_PAGES}`
    const commentRows = await sql<{ id: string; page_id: string; kind: string; body: string; created_at: Date; edited_at: Date | null }[]>`
      SELECT c.id, t.page_id, t.kind, c.body, c.created_at, c.edited_at
      FROM comments c JOIN comment_threads t ON t.tenant_id = c.tenant_id AND t.id = c.thread_id
      WHERE c.author_sub = ${sub} AND c.deleted_at IS NULL
      ORDER BY c.created_at DESC, c.id LIMIT ${PERSONAL_EXPORT_MAX_COMMENTS}`

    const sessions = (await listMemberSessions(deps.valkey, tenant.id, sub, '')).map((s) => ({
      // The session handle is omitted: it identifies a live session.
      signInMethod: s.door, device: s.device, signedInAt: iso(s.createdAt), lastActiveAt: iso(s.lastActiveAt),
    }))

    const profile = {
      formatVersion: PERSONAL_EXPORT_FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      workspace: { id: tenant.id, slug: tenant.slug },
      member: {
        sub: m.sub, email: m.email, name: m.display_name, displayNameOverride: m.display_name_override, role: m.role,
        pictureUrl: m.picture_url, hasAvatar: m.has_avatar, locale: m.locale, uiLocale: m.ui_locale, joinedAt: iso(m.created_at as Date),
      },
      settings: {
        editor: {
          keymap: m.editor_keymap, displayMode: m.editor_display_mode, hideMarks: m.editor_hide_marks,
          vimClipboard: m.editor_vim_clipboard, chrome: m.editor_chrome, keybindings: m.keybindings,
        },
        onboardingCompletedAt: iso(m.onboarding_completed_at as Date | null),
        notifications: {
          enabled: m.notifications_enabled, defaultEventMask: m.default_event_mask,
          emailImmediate: m.email_immediate, emailDigest: m.email_digest,
        },
      },
      // Kinds and dates only. Nothing here can be used to sign in as the person.
      signInMethods: {
        password: password ? { setAt: iso(password.created_at), changedAt: iso(password.updated_at) } : null,
        secondFactors: factors.map((f) => ({
          kind: f.kind, label: f.label, addedAt: iso(f.created_at), confirmedAt: iso(f.confirmed_at), lastUsedAt: iso(f.last_used_at),
        })),
        linkedIdentities: links.map((l) => ({ connectionId: l.connection_id, linkedAt: iso(l.created_at) })),
      },
      sessions,
      apiKeys: keys.map((k) => ({ name: k.name, createdAt: iso(k.created_at), lastUsedAt: iso(k.last_used_at), revokedAt: iso(k.revoked_at) })),
    }
    return { profile, pageRows, commentRows, watchRows }
  })

  // Current view permission, checked per id with the same `check` the export routes use.
  const viewable = new Map<string, boolean>()
  const pageViewable = async (id: string) => {
    let v = viewable.get(id)
    if (v === undefined) { v = await canView('page', id); viewable.set(id, v) }
    return v
  }

  const tree: TreePage[] = []
  const usedDirs = new Set<string>()
  const createdPages: { id: string; title: string; createdAt: string | null; updatedAt: string | null; published: boolean; link: string }[] = []
  for (const row of pageRows) {
    if (!(await pageViewable(row.id))) continue
    const title = row.title ?? ''
    const base = `${safeSegment(title, 'untitled')}-${row.id.slice(0, 8)}`
    let dir = `pages/${base}`
    for (let n = 2; usedDirs.has(dir); n++) dir = `pages/${base}-${n}`
    usedDirs.add(dir)
    // The published text where there is one (what everyone else reads), otherwise the person's own draft.
    const body = row.published_md ?? decodeYdocContent(row.ydoc)
    tree.push({ dir, id: row.id, title, body, published: row.published_md != null })
    createdPages.push({ id: row.id, title, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), published: row.published_md != null, link: `/p/${row.id}` })
  }
  // Same bundler as the other exports. Each image is re-checked against its own page's `view`.
  await withTenantTx(tenant, async (sql) => {
    await bundlePages({ sql } as never, deps.fga, deps.storage, sub, tree, files, budget)
  })

  // Titles of live, viewable pages the comments are on. Other comments are left out.
  const commentPageIds = [...new Set(commentRows.map((c) => c.page_id))].filter((id) => viewable.get(id) !== false)
  const titleRows = commentPageIds.length === 0 ? [] : await withTenantTx(tenant, (sql) => sql<{ id: string; title: string | null }[]>`
    SELECT id, title FROM pages WHERE id = ANY(${sql.array(commentPageIds)}) AND deleted_at IS NULL`)
  const titleOf = new Map(titleRows.map((r) => [r.id, r.title ?? '']))
  const comments: { id: string; pageId: string; pageTitle: string; kind: string; body: string; createdAt: string | null; editedAt: string | null; link: string }[] = []
  for (const c of commentRows) {
    if (!titleOf.has(c.page_id) || !(await pageViewable(c.page_id))) continue
    comments.push({ id: c.id, pageId: c.page_id, pageTitle: titleOf.get(c.page_id)!, kind: c.kind, body: c.body, createdAt: iso(c.created_at), editedAt: iso(c.edited_at), link: `/p/${c.page_id}` })
  }

  // Watches name a resource by id only. Keep the ones the person can still view, like everything else.
  const watches: { resource: 'page' | 'space'; id: string; since: string | null }[] = []
  for (const w of watchRows) {
    if (await (w.resource_type === 'page' ? pageViewable(w.resource_id) : canView('space', w.resource_id))) {
      watches.push({ resource: w.resource_type, id: w.resource_id, since: iso(w.created_at) })
    }
  }

  const add = (name: string, text: string) => {
    const data = strToU8(text)
    budget.used += data.length
    if (budget.used > MAX_EXPORT_BYTES) throw new ExportTooLargeError()
    files[name] = data
  }
  add('profile.json', JSON.stringify({ ...profile, watches }, null, 2))
  add('contributions.json', JSON.stringify({ formatVersion: PERSONAL_EXPORT_FORMAT_VERSION, pages: createdPages, comments }, null, 2))
  add('README.txt', [
    'This archive holds your own data from one workspace.',
    '',
    'profile.json         your profile, settings, sign-in methods (kinds and dates only), sessions, API key names and watches',
    'contributions.json   the pages you created and the comments you wrote, with page titles and links',
    'pages/               the pages you created, as Markdown (CommonMark / GFM), with their images',
    '',
    "Only what you can still view is included. Other people's names, emails and comments are not.",
    '',
  ].join('\n'))

  return { body: zipSync(files), pages: tree.length, comments: comments.length }
}
