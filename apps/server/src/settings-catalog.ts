// Account-settings catalog. Has no server dependencies so it can drive both the account route's
// validation and the generated settings reference.

// Validated against the shared LANGS list.
import { LANGS, type Lang } from '@wikistead/i18n-shared'
export { LANGS, type Lang }

export type KeymapMode = 'default' | 'vim' | 'local'
export const KEYMAP_MODES: KeymapMode[] = ['default', 'vim', 'local']

// The two edit display modes. The old 'wysiwyg' value is now the `editor_hide_marks` preference on Live.
export type DisplayModePref = 'live' | 'source' | 'local'
export const DISPLAY_MODE_PREFS: DisplayModePref[] = ['live', 'source', 'local']

/**
 * Normalizes a stored or submitted display mode. A legacy 'wysiwyg' (from an older server or client)
 * means Live with marks hidden. Returns null for an invalid value. A current value maps to itself with
 * hideMarks absent.
 */
export function normalizeDisplayModePref(v: string | null | undefined): { mode: DisplayModePref; hideMarks?: true } | null {
  if (v === 'wysiwyg') return { mode: 'live', hideMarks: true }
  if ((DISPLAY_MODE_PREFS as string[]).includes(v ?? '')) return { mode: v as DisplayModePref }
  return null
}

// Vim register / system clipboard mode. 'paste' makes p/P read the OS clipboard, and yank and delete never
// write it. The vim engine has no stable hook for a full clipboard-as-register mode.
export type VimClipboardMode = 'off' | 'paste'
export const VIM_CLIPBOARD_MODES: VimClipboardMode[] = ['off', 'paste']

// The per-user editor chrome visibility object (JSONB `members.editor_chrome`).
// Visibility only, since the startup mode lives in editor_display_mode. null shows everything. Unknown keys
// and non-booleans are rejected.
export interface EditorChromeVisibility {
  vimToggleVisible: boolean
  modesVisible: { live: boolean; source: boolean; reading: boolean; wysiwyg: boolean }
}
export const CHROME_MODES = ['live', 'source', 'reading', 'wysiwyg'] as const
export function validateEditorChrome(v: unknown): EditorChromeVisibility {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw Object.assign(new Error('invalid editorChrome'), { statusCode: 400 })
  const o = v as Record<string, unknown>
  if (Object.keys(o).sort().join(',') !== 'modesVisible,vimToggleVisible') throw Object.assign(new Error('invalid editorChrome keys'), { statusCode: 400 })
  if (typeof o.vimToggleVisible !== 'boolean') throw Object.assign(new Error('invalid vimToggleVisible'), { statusCode: 400 })
  const mv = o.modesVisible
  if (typeof mv !== 'object' || mv === null || Array.isArray(mv)) throw Object.assign(new Error('invalid modesVisible'), { statusCode: 400 })
  const mo = mv as Record<string, unknown>
  if (Object.keys(mo).sort().join(',') !== [...CHROME_MODES].sort().join(',')) throw Object.assign(new Error('invalid modesVisible keys'), { statusCode: 400 })
  for (const k of CHROME_MODES) if (typeof mo[k] !== 'boolean') throw Object.assign(new Error(`invalid modesVisible.${k}`), { statusCode: 400 })
  return { vimToggleVisible: o.vimToggleVisible, modesVisible: { live: mo.live as boolean, source: mo.source as boolean, reading: mo.reading as boolean, wysiwyg: mo.wysiwyg as boolean } }
}

// Remappable chord commands. Structural keys (`/` `\` Enter/Esc/Tab, mnemonics, ex-commands) and vim's
// own keymap are fixed. Must include every command in the `COMMANDS` list in apps/web/src/app/keybindings.ts, or
// saving the map fails.
export const REMAPPABLE_COMMANDS = ['editor.toggleVim', 'editor.cycleDisplayMode', 'search.focus', 'palette.next', 'palette.prev']
// Keys the browser owns are never bindable (the UI blocks them too).
export const RESERVED_KEYS = ['Mod-w', 'Mod-n', 'Mod-t', 'Ctrl-w', 'Ctrl-n', 'Ctrl-t']

const KEYMAP_DESC: Record<KeymapMode, string> = {
  default: 'Always start in non-vim mode.',
  vim: 'Always start in vim mode (the toolbar toggle still switches for the session).',
  local: "Follow this device's last toolbar choice (the default).",
}
const VIM_CLIPBOARD_DESC: Record<VimClipboardMode, string> = {
  off: 'Pure vim: registers and the OS clipboard stay separate; `"+y` / `"+p` are the only bridge (the default).',
  paste: 'A plain `p` / `P` pastes the system clipboard (URLs auto-linkify like Ctrl+V); `y`/`d` never write it.',
}
const DISPLAY_DESC: Record<DisplayModePref, string> = {
  live: 'Always start in Live preview.',
  source: 'Always start in Source mode.',
  local: "Follow this device's last choice (the default).",
}
// The language of emails. The UI language follows the browser. Overrides the tenant's
// `default_lang` for this member.
const LANG_DESC: Record<Lang, string> = {
  en: 'Mail from this workspace is written in English.',
  ja: 'Mail from this workspace is written in Japanese.',
  de: 'Mail from this workspace is written in German.',
  fr: 'Mail from this workspace is written in French.',
  es: 'Mail from this workspace is written in Spanish.',
  it: 'Mail from this workspace is written in Italian.',
  nl: 'Mail from this workspace is written in Dutch.',
  'pt-BR': 'Mail from this workspace is written in Portuguese (Brazil).',
  ru: 'Mail from this workspace is written in Russian.',
  uk: 'Mail from this workspace is written in Ukrainian.',
  'zh-Hans': 'Mail from this workspace is written in Simplified Chinese.',
  ko: 'Mail from this workspace is written in Korean.',
}

// Japanese text for the same reference (docs/generated/account-settings.ja.md), keyed like the English
// so a missing entry is a compile error. renderAccountSettingsMarkdownJa() rejects entries with no
// Japanese characters.
const KEYMAP_DESC_JA: Record<KeymapMode, string> = {
  default: '常に Vim なしで起動します。',
  vim: '常に Vim モードで起動します（ツールバーのスイッチで、そのセッションの間だけ切り替えることもできます）。',
  local: 'この端末でツールバーを最後に選んだ状態に従います（既定）。',
}
const VIM_CLIPBOARD_DESC_JA: Record<VimClipboardMode, string> = {
  off: 'Vim 本来の動きのままです。レジスタと OS のクリップボードは別々のままで、やり取りできるのは `"+y` と `"+p` だけです（既定）。',
  paste: '通常の `p` / `P` でシステムのクリップボードを貼り付けます（URL は Ctrl+V と同じようにリンクになります）。`y` と `d` がクリップボードに書き込むことはありません。',
}
const DISPLAY_DESC_JA: Record<DisplayModePref, string> = {
  live: '常にライブで起動します。',
  source: '常にソースで起動します。',
  local: 'この端末で最後に選んだ表示に従います（既定）。',
}
// The Japanese names of the languages the mail resolver supports, keyed like LANGS.
const LANG_NAME_JA: Record<Lang, string> = {
  en: '英語',
  ja: '日本語',
  de: 'ドイツ語',
  fr: 'フランス語',
  es: 'スペイン語',
  it: 'イタリア語',
  nl: 'オランダ語',
  'pt-BR': 'ポルトガル語（ブラジル）',
  ru: 'ロシア語',
  uk: 'ウクライナ語',
  'zh-Hans': '簡体字中国語',
  ko: '韓国語',
}

const HEADER = `<!--
  AUTO-GENERATED — DO NOT EDIT BY HAND.
  Source: apps/server/src/settings-catalog.ts.
  Regenerate: pnpm docs:gen · Verify (CI): pnpm docs:check
  Reference for the account settings.
-->`

// Deterministic Markdown for the account settings reference, generated from the validation constants.
export function renderAccountSettingsMarkdown(): string {
  const lines: string[] = [HEADER, '', '# Account settings', '']
  lines.push('## Editor keymap (startup mode, cross-device)', '', '| Value | Meaning |', '|---|---|')
  for (const m of KEYMAP_MODES) lines.push(`| \`${m}\` | ${KEYMAP_DESC[m]} |`)
  lines.push('', '## Editor display mode (startup, cross-device)', '', '| Value | Meaning |', '|---|---|')
  for (const m of DISPLAY_MODE_PREFS) lines.push(`| \`${m}\` | ${DISPLAY_DESC[m]} |`)
  lines.push('', '## Hide Markdown marks (cross-device)', '', '| Value | Meaning |', '|---|---|')
  lines.push('| `false` | Live reveals the Markdown marks where the cursor is (the default). |')
  lines.push('| `true` | Live renders formatting without its Markdown marks, even under the cursor. Source is unaffected, and the marks return while vim is on. |')
  lines.push('', '## Vim system clipboard (cross-device)', '', '| Value | Meaning |', '|---|---|')
  for (const m of VIM_CLIPBOARD_MODES) lines.push(`| \`${m}\` | ${VIM_CLIPBOARD_DESC[m]} |`)
  lines.push('', '## Mail language (mail only, not the app UI)', '', '| Value | Meaning |', '|---|---|')
  for (const l of LANGS) lines.push(`| \`${l}\` | ${LANG_DESC[l]} |`)
  lines.push('', 'Unset falls back to the workspace default, then the language the app last showed you in (`uiLanguage`), then English.')
  lines.push('', '## Custom key bindings', '')
  lines.push(`Rebindable commands: ${REMAPPABLE_COMMANDS.map((c) => `\`${c}\``).join(', ')}.`)
  lines.push('', `Reserved (never bindable — browser-owned): ${RESERVED_KEYS.map((k) => `\`${k}\``).join(', ')}.`)
  lines.push('')
  return lines.join('\n')
}

const HEADER_JA = `<!--
  AUTO-GENERATED. DO NOT EDIT BY HAND.
  Source: apps/server/src/settings-catalog.ts.
  Regenerate: pnpm docs:gen. Verify (CI): pnpm docs:check.
-->`

const HAS_JAPANESE = /[぀-ヿ㐀-䶿一-鿿]/

// Japanese edition of the account settings reference, from the same constants.
export function renderAccountSettingsMarkdownJa(): string {
  const need = (what: string, text: string | undefined): string => {
    if (!text || !text.trim()) throw new Error(`account settings (ja): ${what}: empty`)
    if (!HAS_JAPANESE.test(text)) throw new Error(`account settings (ja): ${what}: has no Japanese text`)
    return text
  }
  const lines: string[] = [HEADER_JA, '', '# アカウント設定', '']
  lines.push('## エディタのキーマップ（起動時のモード・端末をまたいで共通）', '', '| 値 | 意味 |', '|---|---|')
  for (const m of KEYMAP_MODES) lines.push(`| \`${m}\` | ${need(`keymap ${m}`, KEYMAP_DESC_JA[m])} |`)
  lines.push('', '## エディタの表示モード（起動時・端末をまたいで共通）', '', '| 値 | 意味 |', '|---|---|')
  for (const m of DISPLAY_MODE_PREFS) lines.push(`| \`${m}\` | ${need(`display mode ${m}`, DISPLAY_DESC_JA[m])} |`)
  lines.push('', '## Markdown 記号を隠す（端末をまたいで共通）', '', '| 値 | 意味 |', '|---|---|')
  lines.push('| `false` | ライブでは、カーソルのある場所の Markdown 記号を表示します（既定）。 |')
  lines.push('| `true` | ライブでは、カーソルのある場所でも Markdown 記号を隠し、書式だけを表示します。ソースには影響しません。Vim をオンにしている間は、記号が表示されます。 |')
  lines.push('', '## Vim とシステムクリップボード（端末をまたいで共通）', '', '| 値 | 意味 |', '|---|---|')
  for (const m of VIM_CLIPBOARD_MODES) lines.push(`| \`${m}\` | ${need(`vim clipboard ${m}`, VIM_CLIPBOARD_DESC_JA[m])} |`)
  lines.push('', '## メールの言語', '', 'この設定が変えるのはメールの言語だけで、アプリの表示言語は変わりません。', '', '| 値 | 意味 |', '|---|---|')
  for (const l of LANGS) lines.push(`| \`${l}\` | このワークスペースからのメールを${need(`language ${l}`, LANG_NAME_JA[l])}で送ります。 |`)
  lines.push('', '未設定の場合は、ワークスペースの既定の言語に従います。それも未設定なら、アプリが最後に表示した言語（uiLanguage）に従い、それもなければ英語になります。')
  lines.push('', '## キー割り当てのカスタマイズ', '')
  lines.push(`割り当てを変更できるコマンド：${REMAPPABLE_COMMANDS.map((c) => `\`${c}\``).join('、')}。`)
  lines.push('', `予約済みのキー（ブラウザが使うため、割り当てできません）：${RESERVED_KEYS.map((k) => `\`${k}\``).join('、')}。`)
  lines.push('')
  return lines.join('\n')
}
