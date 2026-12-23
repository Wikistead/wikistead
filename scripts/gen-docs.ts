#!/usr/bin/env tsx
// Docs generator and stale check.
//
//   pnpm docs:gen     → (re)write the generated Markdown from code.
//   pnpm docs:check   → regenerate in memory and fail if the committed file differs.
//
// The output is committed under docs/generated.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs'
// @ts-expect-error: repo-root script module, no types
import { ENV_DOCS, scanEnvUsage, scanStringLiterals, scanEnvExample, evaluateEnvCatalog } from './env-catalog.mjs'
// @ts-expect-error: repo-root script module, no types
import { ENV_DOCS_JA, ENV_GROUP_JA, evaluateEnvCatalogJa } from './env-catalog-ja.mjs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderEntitlementsMarkdown } from '../packages/entitlements/src/index.js'
import { renderEventsMarkdown, renderEventsMarkdownJa } from '../packages/events/src/index.js'
import { renderAccountSettingsMarkdown, renderAccountSettingsMarkdownJa } from '../apps/server/src/settings-catalog.js'
// The reference says which events reach a webhook, and the server owns that decision.
import { EGRESS } from '../apps/server/src/webhooks/egress.js'

// The brand kit: the public subset of the design tokens, the mark and the self-hosted fonts, for pages
// that should match the app's look. Internal tokens are not emitted.
const BRAND_TOKENS = ['bg', 'fg', 'fg-dim', 'panel', 'panel-2', 'panel-3', 'border', 'accent', 'accent-fg'] as const

// Type tokens are emitted too, on :root. Internal var() references are rewritten to the kit's own
// names so the values resolve without the product stylesheet.
const FONT_TOKENS: readonly { from: string; to: string }[] = [
  { from: 'font', to: 'font' }, // body/UI: Wikistead Sans JP (+ Inter / Noto fallbacks)
  { from: 'font-code', to: 'font-mono' }, // code: Wikistead Code
]

/**
 * The admin tab labels per locale, from the product's own strings, keyed by registry id
 * (`ADMIN_SURFACES` / `adminNav`), so documentation can use the product's own labels.
 */
function renderAdminTabsJson(): string {
  const nav = (locale: string) =>
    (JSON.parse(readFileSync(join(root, `apps/web/src/i18n/locales/${locale}.json`), 'utf8')) as {
      adminNav: Record<string, string | Record<string, string>>
    }).adminNav
  const en = nav('en')
  const ja = nav('ja')
  // `title` is the console heading and `groups` holds the rail's section headings. Every other key is
  // a tab. The headings are emitted too.
  const ids = Object.keys(en).filter((k) => k !== 'title' && typeof en[k] === 'string').sort()
  const tabs = Object.fromEntries(ids.map((id) => [id, { en: en[id], ja: ja[id] }]))
  const enGroups = (en.groups ?? {}) as Record<string, string>
  const jaGroups = (ja.groups ?? {}) as Record<string, string>
  const groups = Object.fromEntries(Object.keys(enGroups).map((id) => [id, { en: enGroups[id], ja: jaGroups[id] }]))
  return JSON.stringify({ tabs, groups }, null, 2) + '\n'
}

/**
 * The environment reference. The prose lives in `scripts/env-catalog.mjs`. Any disagreement with the
 * code scan throws here.
 */
const ENV_GROUP_ORDER = [
  'Runtime', 'Observability', 'Database', 'Cache and queues', 'Authorization', 'Search', 'Object storage', 'Email',
  'Sign-in', 'Second factors', 'Guests and sharing', 'Billing', 'Background workers', 'Import',
  'AI and MCP', 'Diagrams', 'Extensions', 'Development and tooling',
] as const

interface EnvRow { group?: string; default?: string; what?: string; internal?: string; indirect?: boolean; where?: string[] }

function envCatalogChecked(): Record<string, EnvRow> {
  const docs = ENV_DOCS as Record<string, EnvRow>
  const used = scanEnvUsage(root) as Map<string, Set<string>>
  const indirect = Object.entries(docs).filter(([, r]) => r.indirect)
  const extraFiles = [...new Set(indirect.flatMap(([, r]) => r.where ?? []))]
  const literals = scanStringLiterals(root, indirect.map(([n]) => n), undefined, extraFiles) as Set<string>
  const example = scanEnvExample(readFileSync(join(root, '.env.example'), 'utf8')) as Set<string>
  const violations = evaluateEnvCatalog({ used: new Set(used.keys()), literals, example }) as string[]
  if (violations.length > 0) {
    throw new Error(
      `environment reference: the catalogue and the code disagree —\n  ${violations.join('\n  ')}\n` +
      'Edit scripts/env-catalog.mjs.',
    )
  }
  return docs
}

function renderEnvReference(): string {
  const docs = envCatalogChecked()
  const operator = Object.entries(docs).filter(([, r]) => !r.internal)
  const internal = Object.entries(docs).filter(([, r]) => r.internal)
  const groups = [...new Set(operator.map(([, r]) => r.group!))]
  for (const g of groups) {
    if (!(ENV_GROUP_ORDER as readonly string[]).includes(g)) throw new Error(`environment reference: group "${g}" has no place in ENV_GROUP_ORDER (scripts/gen-docs.ts)`)
  }

  const esc = (t: string) => t.replace(/\|/g, '\\|')
  const out: string[] = [
    // The title omits "reference" because users are looking for the variables.
    '# Environment variables',
    '',
    '<!-- GENERATED by scripts/gen-docs.ts from the code. Do not edit by hand. -->',
    '',
    `Every environment variable this deployment reads: **${operator.length}** an operator may set, plus **${internal.length}** the product sets for itself. The list is walked out of the source, so a variable added tomorrow appears here or the build fails.`,
    '',
    'A blank value is not the same as a missing one: unless a row says otherwise, unset means the default in the second column, and setting a variable to an empty string means the empty string.',
    '',
  ]
  for (const group of ENV_GROUP_ORDER) {
    const rows = operator.filter(([, r]) => r.group === group)
    if (rows.length === 0) continue
    out.push(`## ${group}`, '', '| Variable | Default | What it does |', '| --- | --- | --- |')
    for (const [name, r] of rows) {
      out.push(`| \`${name}\` | ${esc(r.default ?? '')} | ${esc(r.what ?? '')} |`)
    }
    out.push('')
  }
  if (internal.length > 0) {
    out.push(
      '## Not for operators',
      '',
      'These exist so the product and its test harness can talk to themselves. Each one turns a guard off; setting one in a deployment is a way to break something quietly.',
      '',
      '| Variable | Why it is here |',
      '| --- | --- |',
    )
    for (const [name, r] of internal) out.push(`| \`${name}\` | ${esc(r.internal!)} |`)
    out.push('')
  }
  out.push(
    '## What this list cannot see',
    '',
    'The walk reads `process.env.NAME` and the handed-in `env.NAME` form. A read through a computed key is invisible to it — `OIDC_SECRET_ENC_KEY` is fetched that way — so those rows are declared, and the check requires the name to keep appearing in the code (or in the file the row names) rather than trusting the declaration forever.',
    '',
    'Variables read only by optional hosting modules are not listed here.',
    '',
  )
  return out.join('\n')
}

// The Japanese environment reference. Same checks as the English page, plus full Japanese coverage.
function renderEnvReferenceJa(): string {
  const docs = envCatalogChecked()
  const gaps = evaluateEnvCatalogJa({ docs }) as string[]
  if (gaps.length > 0) {
    throw new Error(`environment reference (ja): the Japanese text and the catalogue disagree —\n  ${gaps.join('\n  ')}\nEdit scripts/env-catalog-ja.mjs.`)
  }
  for (const g of ENV_GROUP_ORDER) {
    if (!(ENV_GROUP_JA as Record<string, string>)[g]) throw new Error(`environment reference (ja): group "${g}" has no Japanese name in ENV_GROUP_JA (scripts/env-catalog-ja.mjs)`)
  }
  const ja = ENV_DOCS_JA as Record<string, { default?: string; what?: string; internal?: string }>
  const operator = Object.entries(docs).filter(([, r]) => !r.internal)
  const internal = Object.entries(docs).filter(([, r]) => r.internal)
  const esc = (t: string) => t.replace(/\|/g, '\\|')
  const out: string[] = [
    '# 環境変数',
    '',
    '<!-- GENERATED by scripts/gen-docs.ts from the code. Do not edit by hand. -->',
    '',
    `このデプロイが読む環境変数の一覧です。運用者が設定するものが **${operator.length}** 個、製品が自分で設定するものが **${internal.length}** 個あります。一覧はソースコードから拾っているので、変数を足したのにここに載っていなければ、ビルドが失敗します。`,
    '',
    '空の値と未設定は別物です。行に断りがなければ、未設定のときは 2 列目の既定値が使われ、空文字列を設定したときは空文字列がそのまま使われます。',
    '',
  ]
  for (const group of ENV_GROUP_ORDER) {
    const rows = operator.filter(([, r]) => r.group === group)
    if (rows.length === 0) continue
    out.push(`## ${(ENV_GROUP_JA as Record<string, string>)[group]}`, '', '| 変数 | 既定値 | 説明 |', '| --- | --- | --- |')
    for (const [name] of rows) {
      out.push(`| \`${name}\` | ${esc(ja[name]!.default ?? '')} | ${esc(ja[name]!.what ?? '')} |`)
    }
    out.push('')
  }
  if (internal.length > 0) {
    out.push(
      '## 運用者が設定しない変数',
      '',
      '製品とテスト用のハーネスが、やり取りのために使う変数です。どれも安全装置を 1 つ外すので、デプロイで設定すると、知らないうちに何かが壊れます。',
      '',
      '| 変数 | 存在する理由 |',
      '| --- | --- |',
    )
    for (const [name] of internal) out.push(`| \`${name}\` | ${esc(ja[name]!.internal!)} |`)
    out.push('')
  }
  out.push(
    '## この一覧が拾えないもの',
    '',
    '拾えるのは、`process.env.NAME` と、引数で渡された環境の `env.NAME` の形だけです。キーを計算して読む場合は拾えません。`OIDC_SECRET_ENC_KEY` はその読み方をしているので、こうした変数は手で宣言しています。ただし宣言を信じたままにはせず、その名前がコード（または、その行が示すファイル）に出てくることを検査で確かめ続けています。',
    '',
    '拡張モジュールだけが読む変数は、ここには載っていません。各モジュールがそれぞれ説明します。',
    '',
  )
  return out.join('\n')
}

function renderBrandCss(): string {
  const src = readFileSync(join(root, 'apps/web/src/styles/tokens.css'), 'utf8')
  const themes: Record<'light' | 'dark', Record<string, string>> = { light: {}, dark: {} }
  let current: 'light' | 'dark' | null = null
  for (const line of src.split('\n')) {
    const scheme = line.match(/color-scheme:\s*(light|dark)/)
    if (scheme) { current = scheme[1] as 'light' | 'dark'; continue }
    const decl = line.match(/^\s*--([a-z0-9-]+):\s*([^;]+);/)
    if (!decl || !current) continue
    const [, name, value] = decl
    if ((BRAND_TOKENS as readonly string[]).includes(name!) && !(name! in themes[current])) {
      themes[current][name!] = value!.trim()
    }
  }
  for (const t of ['light', 'dark'] as const) {
    for (const name of BRAND_TOKENS) {
      if (!(name in themes[t])) throw new Error(`brand kit: token --${name} not found for ${t} in tokens.css — the extraction or the token moved`)
    }
  }
  // For fonts the first declaration wins (they are theme-independent) and a missing one is an error. var(--font)
  // is rewritten to var(--wks-font) so it resolves inside the consuming site.
  const fonts: Record<string, string> = {}
  for (const line of src.split('\n')) {
    const decl = line.match(/^\s*--([a-z0-9-]+):\s*([^;]+);/)
    if (!decl) continue
    const [, name, value] = decl
    const spec = FONT_TOKENS.find((f) => f.from === name)
    if (spec && !(spec.to in fonts)) fonts[spec.to] = value!.trim().replace(/var\(--font\)/g, 'var(--wks-font)')
  }
  for (const spec of FONT_TOKENS) {
    if (!(spec.to in fonts)) throw new Error(`brand kit: font token --${spec.from} not found in tokens.css — the extraction or the token moved`)
  }
  const block = (vars: Record<string, string>) => BRAND_TOKENS.map((n) => `  --wks-${n}: ${vars[n]};`).join('\n')
  return [
    '/* AUTO-GENERATED — DO NOT EDIT BY HAND.',
    ' * Source: apps/web/src/styles/tokens.css (the public brand subset, including type tokens).',
    ' * Regenerate: pnpm docs:gen · Verify (CI): pnpm docs:check',
    ' * Font faces are not in the kit: Wikistead Sans JP / Wikistead Code (IBM Plex, renamed) / Inter / Noto Sans JP ship as @fontsource-derived',
    ' * woff2 (the same delivery the product uses); the retired Wikistead Mono woff2 still rides beside this file. */',
    ':root {',
    block(themes.light),
    FONT_TOKENS.map((f) => `  --wks-${f.to}: ${fonts[f.to]};`).join('\n'),
    '}',
    ":root[data-theme='dark'] {",
    block(themes.dark),
    '}',
    '',
  ].join('\n')
}

// The mark and font files are copied with the tokens and compared byte-for-byte in --check.
// The fonts are OFL-1.1, so their licence files are copied too.
const BRAND_ASSETS: { from: string; to: string }[] = [
  { from: 'apps/web/public/favicon.svg', to: 'docs/generated/brand/favicon.svg' },
  { from: 'apps/web/public/icon-solid.svg', to: 'docs/generated/brand/icon-solid.svg' },
  // The full lockup (mark plus outlined wordmark), generated by scripts/render-logo-lockup.py.
  { from: 'apps/web/public/logo.svg', to: 'docs/generated/brand/logo.svg' },
  // Sarasa Fixed J is the base --font-body-vim face.
  { from: 'apps/web/src/assets/fonts/sarasa-fixed-j-Regular.woff2', to: 'docs/generated/brand/fonts/sarasa-fixed-j-Regular.woff2' },
  { from: 'apps/web/src/assets/fonts/sarasa-fixed-j-Bold.woff2', to: 'docs/generated/brand/fonts/sarasa-fixed-j-Bold.woff2' },
  { from: 'apps/web/src/assets/fonts/wikistead-mono-Regular.woff2', to: 'docs/generated/brand/fonts/wikistead-mono-Regular.woff2' },
  { from: 'apps/web/src/assets/fonts/wikistead-mono-Bold.woff2', to: 'docs/generated/brand/fonts/wikistead-mono-Bold.woff2' },
  { from: 'apps/web/src/assets/fonts/LICENSE-SarasaGothic.txt', to: 'docs/generated/brand/fonts/LICENSE-SarasaGothic.txt' },
  { from: 'apps/web/src/assets/fonts/LICENSE-SourceCodePro.txt', to: 'docs/generated/brand/fonts/LICENSE-SourceCodePro.txt' },
]

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')

// Each generated surface: its renderer and the committed output path.
const SURFACES: { name: string; outPath: string; render: () => string }[] = [
  {
    name: 'entitlement levers',
    // The file name becomes the docs URL.
    outPath: join(root, 'docs/generated/plan-contents.md'),
    render: renderEntitlementsMarkdown,
  },
  {
    name: 'domain events',
    outPath: join(root, 'docs/generated/webhook-events.md'),
    render: () => renderEventsMarkdown(EGRESS),
  },
  {
    name: 'account settings',
    outPath: join(root, 'docs/generated/account-settings.md'),
    render: renderAccountSettingsMarkdown,
  },
  // Japanese editions are written beside the English ones.
  {
    name: 'domain events (ja)',
    outPath: join(root, 'docs/generated/webhook-events.ja.md'),
    render: () => renderEventsMarkdownJa(EGRESS),
  },
  {
    name: 'account settings (ja)',
    outPath: join(root, 'docs/generated/account-settings.ja.md'),
    render: renderAccountSettingsMarkdownJa,
  },
  {
    name: 'environment reference (ja)',
    outPath: join(root, 'docs/generated/environment-variables.ja.md'),
    render: renderEnvReferenceJa,
  },
  {
    name: 'brand kit (tokens)',
    outPath: join(root, 'docs/generated/brand/tokens.css'),
    render: renderBrandCss,
  },
  {
    // The admin console's tab labels, as data.
    name: 'admin tab labels',
    outPath: join(root, 'docs/generated/admin-tabs.json'),
    render: renderAdminTabsJson,
  },
  {
    // The environment reference, generated so it can be checked against the code.
    name: 'environment reference',
    outPath: join(root, 'docs/generated/environment-variables.md'),
    render: renderEnvReference,
  },
  {
    // The release version as a plain file. Only the root package.json version, so it changes on
    // release commits and nothing else.
    name: 'source-version marker',
    outPath: join(root, 'docs/generated/.source-version'),
    render: () => `${(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version}\n`,
  },
]

const check = process.argv.includes('--check')
let stale = false

for (const s of SURFACES) {
  const next = s.render()
  if (check) {
    const current = existsSync(s.outPath) ? readFileSync(s.outPath, 'utf8') : ''
    if (current !== next) {
      stale = true
      console.error(`STALE: ${s.name} — ${s.outPath.replace(root, '.')} is out of date. Run \`pnpm docs:gen\`.`)
    }
  } else {
    mkdirSync(dirname(s.outPath), { recursive: true })
    writeFileSync(s.outPath, next)
    console.log(`generated: ${s.name} → ${s.outPath.replace(root, '.')}`)
  }
}

for (const asset of BRAND_ASSETS) {
  const from = join(root, asset.from)
  const to = join(root, asset.to)
  const want = readFileSync(from)
  if (check) {
    const have = existsSync(to) ? readFileSync(to) : Buffer.alloc(0)
    if (!want.equals(have)) {
      stale = true
      console.error(`STALE: brand asset — ${asset.to} differs from ${asset.from}. Run \`pnpm docs:gen\`.`)
    }
  } else {
    mkdirSync(dirname(to), { recursive: true })
    writeFileSync(to, want)
    console.log(`generated: brand asset → ${asset.to}`)
  }
}

// The loop above copies only what BRAND_ASSETS lists, so a removed source would leave a stale output.
// Every file in the destination must still be listed.
{
  const brandRoot = join(root, 'docs/generated/brand')
  // tokens.css is written into the same directory by 'brand kit (tokens)', so SURFACES outputs count too.
  const expected = new Set([...BRAND_ASSETS.map((a) => join(root, a.to)), ...SURFACES.map((s) => s.outPath)])
  const walk = (dir: string): string[] => {
    if (!existsSync(dir)) return []
    const out: string[] = []
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry)
      if (statSync(p).isDirectory()) out.push(...walk(p))
      else out.push(p)
    }
    return out
  }
  const orphans = walk(brandRoot).filter((p) => !expected.has(p))
  for (const orphan of orphans) {
    const rel = relative(root, orphan)
    if (check) {
      stale = true
      console.error(`STALE: orphaned brand asset — ${rel} is no longer produced by BRAND_ASSETS. Run \`pnpm docs:gen\`.`)
    } else {
      rmSync(orphan)
      console.log(`removed orphaned brand asset: ${rel}`)
    }
  }
}


if (check) {
  if (stale) {
    console.error('Generated docs are stale (code changed without regenerating). Run `pnpm docs:gen`.')
    process.exit(1)
  }
  console.log('OK: generated docs are up to date.')
}
