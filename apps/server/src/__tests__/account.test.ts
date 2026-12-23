import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pool } from '../db/pool.js'
import { acquireTenantDb, type TenantDb } from '../db/index.js'
import { buildApp } from '../app.js'
import { getAccountSettings, updateAccountSettings, setAvatar, clearAvatar } from '../routes/account.js'
import { linkMemberIdentity } from '../auth/member-identities.js'
import type { Tenant } from '@wikistead/types'
import { LANGS } from '@wikistead/i18n-shared'

const admin = postgres(process.env.DATABASE_ADMIN_URL!)
const TENANT = 'tenant_dev'
const asTenant = (id: string): Tenant => ({ id, slug: id, plan: 'free', isolation: 'logical' }) as Tenant
const SUB_A = `acct-a-${Date.now().toString(36)}`
const SUB_B = `acct-b-${Date.now().toString(36)}`
const SUB_C = `acct-c-${Date.now().toString(36)}` // local member who later links an OIDC connection
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)])

let app: FastifyInstance
let db: TenantDb

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  db = await acquireTenantDb(asTenant(TENANT))
  for (const sub of [SUB_A, SUB_B, SUB_C]) {
    await admin`INSERT INTO members (tenant_id, sub, email, display_name, role)
      VALUES (${TENANT}, ${sub}, ${`${sub}@x.test`}, 'IdP Name', 'member')
      ON CONFLICT (tenant_id, sub) DO NOTHING`
  }
  // Only local users may override their display name. SUB_A and SUB_C are local, and SUB_B stays 'oidc'.
  await admin`UPDATE members SET identity_source = 'local' WHERE tenant_id = ${TENANT} AND sub IN (${SUB_A}, ${SUB_C})`
}, 30_000)

afterAll(async () => {
  // member_identities rows cascade with the member row.
  await admin`DELETE FROM members WHERE sub IN (${SUB_A}, ${SUB_B}, ${SUB_C})`.catch(() => {})
  await db.release()
  await app.close()
  await admin.end()
  await pool.end()
}, 30_000)

describe('account settings', () => {
  it('the effective name is the override, else the OIDC name, and updating sets the override', async () => {
    expect((await getAccountSettings(db, { subject: SUB_A })).displayName).toBe('IdP Name')
    const after = await updateAccountSettings(db, { subject: SUB_A, displayNameOverride: 'My Name' })
    expect(after.displayName).toBe('My Name')
    expect(after.oidcDisplayName).toBe('IdP Name') // still available, for "reset to IdP name"
    expect(after.displayNameOverride).toBe('My Name')
  })

  it('a blank override clears it (falls back to the OIDC name)', async () => {
    await updateAccountSettings(db, { subject: SUB_A, displayNameOverride: 'X' })
    const after = await updateAccountSettings(db, { subject: SUB_A, displayNameOverride: '   ' })
    expect(after.displayNameOverride).toBeNull()
    expect(after.displayName).toBe('IdP Name')
  })

  // The IdP is authoritative for OIDC members' display names, to prevent impersonation.
  it('refuses a display name override for an OIDC member but allows it for a local one', async () => {
    // Later tests rely on SUB_B being otherwise untouched.
    await expect(updateAccountSettings(db, { subject: SUB_B, displayNameOverride: 'Impostor' }))
      .rejects.toMatchObject({ statusCode: 403 })
    const [row] = await admin<{ display_name_override: string | null }[]>`SELECT display_name_override FROM members WHERE tenant_id = ${TENANT} AND sub = ${SUB_B}`
    expect(row!.display_name_override, 'the refused override never wrote').toBeNull()
    expect((await updateAccountSettings(db, { subject: SUB_A, displayNameOverride: 'Local Choice' })).displayNameOverride).toBe('Local Choice')
  })

  // identity_source stays 'local' after a password user links an OIDC connection, so the guard must
  // also check linked identities.
  it('refuses the override for a local member with a linked provider, and linking clears it', async () => {
    await updateAccountSettings(db, { subject: SUB_C, displayNameOverride: 'Before Link' })
    expect((await getAccountSettings(db, { subject: SUB_C })).displayNameOverride).toBe('Before Link')

    await linkMemberIdentity(db, TENANT, `linked-conn-${SUB_C}`, `linked-ext-${SUB_C}`, SUB_C, { skip: 'test fixture' })

    // Linking clears an existing override in the same write.
    expect((await getAccountSettings(db, { subject: SUB_C })).displayNameOverride, 'cleared by the link write').toBeNull()

    await expect(updateAccountSettings(db, { subject: SUB_C, displayNameOverride: 'After Link' }))
      .rejects.toMatchObject({ statusCode: 403 })
    const [row] = await admin<{ display_name_override: string | null }[]>`SELECT display_name_override FROM members WHERE tenant_id = ${TENANT} AND sub = ${SUB_C}`
    expect(row!.display_name_override, 'the refused override never wrote').toBeNull()
  })

  it('keeps the override across a re-login OIDC upsert', async () => {
    await updateAccountSettings(db, { subject: SUB_A, displayNameOverride: 'Sticky' })
    // Simulate the login upsert, which writes only display_name.
    await admin`UPDATE members SET display_name = 'New IdP Name' WHERE sub = ${SUB_A}`
    const after = await getAccountSettings(db, { subject: SUB_A })
    expect(after.displayName).toBe('Sticky')        // override still wins
    expect(after.oidcDisplayName).toBe('New IdP Name')
  })

  it('keymap mode round-trips (default/vim/local), defaults to local, rejects invalid', async () => {
    expect((await getAccountSettings(db, { subject: SUB_B })).editorKeymap).toBe('local') // null → 'local'
    for (const m of ['vim', 'default', 'local'] as const) {
      expect((await updateAccountSettings(db, { subject: SUB_A, editorKeymap: m })).editorKeymap).toBe(m)
    }
    await expect(updateAccountSettings(db, { subject: SUB_A, editorKeymap: 'emacs' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('vim clipboard mode round-trips (off/paste), defaults to off, rejects invalid', async () => {
    expect((await getAccountSettings(db, { subject: SUB_B })).editorVimClipboard).toBe('off') // null → 'off' (pure vim)
    for (const m of ['paste', 'off'] as const) {
      expect((await updateAccountSettings(db, { subject: SUB_A, editorVimClipboard: m })).editorVimClipboard).toBe(m)
    }
    // 'full' is deliberately not a supported value.
    for (const bad of ['full', 'unnamedplus', '']) {
      await expect(updateAccountSettings(db, { subject: SUB_A, editorVimClipboard: bad })).rejects.toMatchObject({ statusCode: 400 })
    }
  })

  it('display-mode pref round-trips (live/source/local), defaults to local, rejects invalid', async () => {
    expect((await getAccountSettings(db, { subject: SUB_B })).editorDisplayMode).toBe('local') // null → 'local'
    for (const m of ['live', 'source', 'local'] as const) {
      expect((await updateAccountSettings(db, { subject: SUB_A, editorDisplayMode: m })).editorDisplayMode).toBe(m)
    }
    // 'reading' was never a startup value, and is no longer a mode at all
    await expect(updateAccountSettings(db, { subject: SUB_A, editorDisplayMode: 'reading' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(updateAccountSettings(db, { subject: SUB_A, editorDisplayMode: 'junk' })).rejects.toMatchObject({ statusCode: 400 })
  })

  // WYSIWYG is stored as the editor_hide_marks preference. It is no display mode.
  describe('hide Markdown marks', () => {
    const row = async (sub: string) =>
      (await admin<{ editor_display_mode: string | null; editor_hide_marks: boolean }[]>`SELECT editor_display_mode, editor_hide_marks FROM members WHERE tenant_id = ${TENANT} AND sub = ${sub}`)[0]!

    it('round-trips as a boolean, defaults to false, rejects a non-boolean, and is self-scoped', async () => {
      expect((await getAccountSettings(db, { subject: SUB_B })).editorHideMarks, 'off by default').toBe(false)
      expect((await updateAccountSettings(db, { subject: SUB_A, editorHideMarks: true })).editorHideMarks).toBe(true)
      expect((await row(SUB_A)).editor_hide_marks, 'the column agrees, not just the response').toBe(true)
      expect((await updateAccountSettings(db, { subject: SUB_A, editorHideMarks: false })).editorHideMarks).toBe(false)
      await expect(updateAccountSettings(db, { subject: SUB_A, editorHideMarks: 'yes' as unknown as boolean })).rejects.toMatchObject({ statusCode: 400 })
      expect((await getAccountSettings(db, { subject: SUB_B })).editorHideMarks, 'B untouched').toBe(false)
    })

    it('stores the retired "wysiwyg" mode from older clients as live with hidden marks', async () => {
      await updateAccountSettings(db, { subject: SUB_A, editorDisplayMode: 'source', editorHideMarks: false })
      const after = await updateAccountSettings(db, { subject: SUB_A, editorDisplayMode: 'wysiwyg' })
      expect(after.editorDisplayMode).toBe('live')
      expect(after.editorHideMarks).toBe(true)
      expect(await row(SUB_A)).toEqual({ editor_display_mode: 'live', editor_hide_marks: true })
      // an explicit hide-marks in the same request wins over the one the legacy value implies
      const explicit = await updateAccountSettings(db, { subject: SUB_A, editorDisplayMode: 'wysiwyg', editorHideMarks: false })
      expect(explicit.editorHideMarks).toBe(false)
    })

    it('reads a stored "wysiwyg" mode (from older servers) as live with hidden marks', async () => {
      await admin`UPDATE members SET editor_display_mode = 'wysiwyg', editor_hide_marks = false WHERE tenant_id = ${TENANT} AND sub = ${SUB_A}`
      const s = await getAccountSettings(db, { subject: SUB_A })
      expect(s.editorDisplayMode).toBe('live')
      expect(s.editorHideMarks).toBe(true)
    })

    it('migration 156 rewrites each retired stored value and is idempotent', async () => {
      // Runs the statement from the migration file itself.
      const sql = readFileSync(resolve(import.meta.dirname, '../../../../infra/db/migrations/156_editor_hide_marks.sql'), 'utf8')
      const update = sql.split('\n').filter((l) => !l.startsWith('--')).join('\n').split(';').map((x) => x.trim()).find((x) => x.startsWith('UPDATE members'))
      expect(update, 'the migration still carries its UPDATE').toBeTruthy()
      await admin`UPDATE members SET editor_display_mode = 'wysiwyg', editor_hide_marks = false WHERE tenant_id = ${TENANT} AND sub = ${SUB_A}`
      await admin`UPDATE members SET editor_display_mode = 'source', editor_hide_marks = false WHERE tenant_id = ${TENANT} AND sub = ${SUB_B}`
      await admin`UPDATE members SET editor_display_mode = NULL, editor_hide_marks = false WHERE tenant_id = ${TENANT} AND sub = ${SUB_C}`
      for (let i = 0; i < 2; i++) {
        await admin.unsafe(update!)
        expect(await row(SUB_A), `run ${i + 1}: wysiwyg → live + hide marks`).toEqual({ editor_display_mode: 'live', editor_hide_marks: true })
        expect(await row(SUB_B), `run ${i + 1}: source is untouched`).toEqual({ editor_display_mode: 'source', editor_hide_marks: false })
        expect(await row(SUB_C), `run ${i + 1}: unset is untouched`).toEqual({ editor_display_mode: null, editor_hide_marks: false })
      }
      await admin`UPDATE members SET editor_display_mode = NULL, editor_hide_marks = false WHERE tenant_id = ${TENANT} AND sub IN (${SUB_A}, ${SUB_B})`
    })
  })

  // Mail language override, stored on members.locale. Null means unset.
  it('round-trips every registered language, rejects unknown codes, and null clears it', async () => {
    expect((await getAccountSettings(db, { subject: SUB_B })).language, 'unset by default').toBeNull()
    // Iterates LANGS so newly registered languages are covered automatically.
    for (const l of LANGS) {
      expect((await updateAccountSettings(db, { subject: SUB_A, language: l })).language).toBe(l)
      const [row] = await admin<{ locale: string | null }[]>`SELECT locale FROM members WHERE tenant_id = ${TENANT} AND sub = ${SUB_A}`
      expect(row!.locale, 'stored in the column').toBe(l)
    }
    await expect(updateAccountSettings(db, { subject: SUB_A, language: 'xx' })).rejects.toMatchObject({ statusCode: 400 })
    expect((await updateAccountSettings(db, { subject: SUB_A, language: null })).language, 'explicit null clears it').toBeNull()
    // self-scope: B untouched throughout
    expect((await getAccountSettings(db, { subject: SUB_B })).language).toBeNull()
  })

  it('editorChrome round-trips with a strict shape and the onboarding marker is one-way', async () => {
    // default (never enrolled): null chrome + null onboarding marker
    const before = await getAccountSettings(db, { subject: SUB_B })
    expect(before.editorChrome).toBeNull()
    expect(before.onboardingCompletedAt).toBeNull()

    const chrome = { vimToggleVisible: false, modesVisible: { live: false, source: false, reading: true, wysiwyg: true } }
    const after = await updateAccountSettings(db, { subject: SUB_A, editorChrome: chrome, onboardingCompleted: true })
    expect(after.editorChrome).toEqual(chrome)
    expect(after.onboardingCompletedAt).not.toBeNull()

    // The marker is one-way. Repeating keeps the original timestamp, and false is rejected.
    const again = await updateAccountSettings(db, { subject: SUB_A, onboardingCompleted: true })
    expect(again.onboardingCompletedAt).toBe(after.onboardingCompletedAt)
    await expect(updateAccountSettings(db, { subject: SUB_A, onboardingCompleted: false as unknown as boolean })).rejects.toMatchObject({ statusCode: 400 })

    // strict shape: junk / missing keys / non-boolean / extra keys all 400
    await expect(updateAccountSettings(db, { subject: SUB_A, editorChrome: 'junk' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(updateAccountSettings(db, { subject: SUB_A, editorChrome: { vimToggleVisible: true } })).rejects.toMatchObject({ statusCode: 400 })
    await expect(updateAccountSettings(db, { subject: SUB_A, editorChrome: { vimToggleVisible: 'yes', modesVisible: chrome.modesVisible } })).rejects.toMatchObject({ statusCode: 400 })
    await expect(updateAccountSettings(db, { subject: SUB_A, editorChrome: { ...chrome, extra: 1 } })).rejects.toMatchObject({ statusCode: 400 })
    await expect(updateAccountSettings(db, { subject: SUB_A, editorChrome: { vimToggleVisible: true, modesVisible: { live: true } } })).rejects.toMatchObject({ statusCode: 400 })

    // explicit null resets to defaults (all shown)
    expect((await updateAccountSettings(db, { subject: SUB_A, editorChrome: null })).editorChrome).toBeNull()
    // self-scope: B untouched throughout
    expect((await getAccountSettings(db, { subject: SUB_B })).editorChrome).toBeNull()
  })

  it('keybindings round-trip and reject an unknown command, a duplicate key or a reserved key', async () => {
    expect((await getAccountSettings(db, { subject: SUB_B })).keybindings).toEqual({}) // null → {}
    const ok = await updateAccountSettings(db, { subject: SUB_A, keybindings: { "editor.toggleVim": "Ctrl-Alt-v", "search.focus": "Mod-k" } })
    expect(ok.keybindings).toEqual({ "editor.toggleVim": "Ctrl-Alt-v", "search.focus": "Mod-k" })
    expect((await getAccountSettings(db, { subject: SUB_A })).keybindings["editor.toggleVim"]).toBe("Ctrl-Alt-v")
    await expect(updateAccountSettings(db, { subject: SUB_A, keybindings: { "bogus.cmd": "F2" } })).rejects.toMatchObject({ statusCode: 400 }) // unknown command
    await expect(updateAccountSettings(db, { subject: SUB_A, keybindings: { "editor.toggleVim": "Ctrl-x", "search.focus": "Ctrl-x" } })).rejects.toMatchObject({ statusCode: 400 }) // duplicate
    await expect(updateAccountSettings(db, { subject: SUB_A, keybindings: { "search.focus": "Mod-w" } })).rejects.toMatchObject({ statusCode: 400 }) // browser-reserved
  })

  it('updating A never touches B', async () => {
    await updateAccountSettings(db, { subject: SUB_A, displayNameOverride: 'Only A', editorKeymap: 'vim', keybindings: { "editor.toggleVim": "Ctrl-Alt-b" } })
    const b = await getAccountSettings(db, { subject: SUB_B })
    expect(b.keybindings).toEqual({}) // B's keybindings untouched
    expect(b.displayNameOverride).toBeNull() // B untouched
    expect(b.editorKeymap).toBe('local')
  })

  it('accepts a PNG avatar, rejects SVG and oversize files, and clearing removes it', async () => {
    await setAvatar(db, app.storageDriver, { tenantId: TENANT, subject: SUB_B, dataBase64: PNG.toString('base64') })
    expect((await getAccountSettings(db, { subject: SUB_B })).hasAvatar).toBe(true)

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    await expect(setAvatar(db, app.storageDriver, { tenantId: TENANT, subject: SUB_B, dataBase64: svg.toString('base64') }))
      .rejects.toMatchObject({ statusCode: 400, code: 'unsupported_image' }) // public asset → no SVG (stored XSS)
    const big = Buffer.concat([PNG, Buffer.alloc(520 * 1024, 1)])
    await expect(setAvatar(db, app.storageDriver, { tenantId: TENANT, subject: SUB_B, dataBase64: big.toString('base64') }))
      .rejects.toMatchObject({ statusCode: 413, code: 'image_too_large' }) // a code the screen can word

    await clearAvatar(db, { tenantId: TENANT, subject: SUB_B })
    expect((await getAccountSettings(db, { subject: SUB_B })).hasAvatar).toBe(false)
  })

  it('email prefs have defaults, round-trip and are type-checked', async () => {
    const before = await getAccountSettings(db, { subject: SUB_B })
    expect(before.emailImmediate, 'immediate defaults on').toBe(true)
    expect(before.emailDigest, 'digest defaults off').toBe(false)
    await updateAccountSettings(db, { subject: SUB_B, emailImmediate: false, emailDigest: true })
    const after = await getAccountSettings(db, { subject: SUB_B })
    expect(after.emailImmediate).toBe(false)
    expect(after.emailDigest).toBe(true)
    await expect(updateAccountSettings(db, { subject: SUB_B, emailImmediate: 'yes' as unknown as boolean }))
      .rejects.toMatchObject({ statusCode: 400 })
    await updateAccountSettings(db, { subject: SUB_B, emailImmediate: true, emailDigest: false }) // restore
  })

  it('an unauthenticated request to /me/settings is rejected (401)', async () => {
    const res = await app.inject({ method: 'GET', url: '/me/settings', headers: { host: 'dev.localhost' } })
    expect(res.statusCode).toBe(401)
  })
})
