// The one page a new workspace opens with. Plain CommonMark/GFM (no macros, no directives), so it
// reads the same in the editor, in an export and in any other Markdown tool. It is an ordinary draft the
// creator can edit or delete, and nothing recreates it once it is gone.
import type { Lang } from '../locale.js'
import type { OpenFgaClient } from '@openfga/sdk'
import type { TenantDb } from '../db/index.js'
import type { SearchDriver } from '../search/index.js'
import { createPage } from '../routes/pages.js'

export interface GettingStartedCopy {
  title: string
  body: string
}

const EN: GettingStartedCopy = {
  title: 'Getting started',
  body: `# Getting started

Welcome. This page is yours: edit it, move it, or delete it whenever you like. Nothing brings it back.

## Pages

Everything you write is a page, and a page is plain Markdown. Headings, lists, tables and task lists show up as you type them, and the file underneath stays standard Markdown that you can export at any time.

- Press **New page** in the sidebar to start one.
- Type \`/\` at the start of a line to insert a table, a callout, a diagram and more.
- Drag a page in the sidebar to nest it under another.

## Links

Pages are connected by links, not buried in folders.

- Type \`[[\` and start a title to link another page.
- A page lists the pages that link to it, so a link works in both directions.

## Sharing

- Press **Share** on a page to invite a teammate or to make a link for someone without an account.
- A link can be view-only or editable, can carry a password, and can expire on a date you choose.
- Revoke a link at any time from the same dialog.

## Search

Press \`Ctrl+K\` (\`Cmd+K\` on a Mac) to search every page you are allowed to see.

## Next

- [ ] Rename this page, or delete it
- [ ] Write your first real page
- [ ] Invite a teammate
`,
}

const JA: GettingStartedCopy = {
  title: 'はじめに',
  body: `# はじめに

ようこそ。このページはあなたのものです。自由に編集、移動、削除できます。削除したページが自動で戻ることはありません。

## ページ

書くものはすべてページで、ページは普通の Markdown です。見出し、リスト、表、タスクリストは入力するとその場で整形され、中身は標準の Markdown のままなので、いつでも書き出せます。

- サイドバーの「新しいページ」でページを作ります。
- 行頭で \`/\` を入力すると、表、コールアウト、図などを挿入できます。
- サイドバーでページをドラッグすると、別のページの下に入れられます。

## リンク

ページはフォルダに埋もれるのではなく、リンクでつながります。

- \`[[\` に続けてタイトルを入力すると、ほかのページへのリンクを作れます。
- 各ページには、そのページへリンクしているページの一覧が出るので、リンクは双方向にたどれます。

## 共有

- ページの「共有」から、チームメンバーを招待したり、アカウントのない相手向けのリンクを作ったりできます。
- リンクは閲覧のみ・編集可を選べ、パスワードを付けることも、日時を指定して期限を決めることもできます。
- リンクは同じ画面からいつでも無効にできます。

## 検索

\`Ctrl+K\`（Mac は \`Cmd+K\`）で、見られるすべてのページを検索できます。

## 次にやること

- [ ] このページの名前を変える、または削除する
- [ ] 最初のページを書く
- [ ] チームメンバーを招待する
`,
}

/** Languages with their own copy. Every other language reads the English page. */
const COPY: Partial<Record<Lang, GettingStartedCopy>> = { en: EN, ja: JA }

export function gettingStartedCopy(lang: Lang): GettingStartedCopy {
  return COPY[lang] ?? EN
}

/**
 * Create the Getting started page in `spaceId` for `userId`, once per workspace. A per-tenant
 * advisory lock covers the "any page yet?" check so concurrent first sign-ins seed once. Workspaces
 * that already have pages never get one. It goes through `createPage` (a draft visible to its
 * creator) with no `plan`, so the storage quota cannot refuse it.
 */
export async function seedGettingStartedPage(
  db: TenantDb,
  fga: OpenFgaClient,
  driver: SearchDriver,
  args: { tenantId: string; spaceId: string; userId: string; lang: Lang },
): Promise<string | null> {
  const copy = gettingStartedCopy(args.lang)
  const claimed = await db.tx(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`getting-started:${args.tenantId}`}))`
    const [{ n }] = await tx<[{ n: string }]>`SELECT count(*)::text AS n FROM pages`
    return n === '0'
  })
  if (!claimed) return null
  // The lock is released when that transaction ends and createPage opens its own, so the insert path
  // re-checks under the same lock in `onCreatedInTx`.
  const page = await createPage(db, fga, driver, {
    tenantId: args.tenantId,
    spaceId: args.spaceId,
    userId: args.userId,
    title: copy.title,
    seedMd: copy.body,
    onCreatedInTx: async (tx, pageId) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`getting-started:${args.tenantId}`}))`
      const [{ n }] = await tx<[{ n: string }]>`SELECT count(*)::text AS n FROM pages WHERE id <> ${pageId}`
      if (n !== '0') throw Object.assign(new Error('workspace already has pages'), { code: 'getting_started_skip' })
    },
  }).catch((err: unknown) => {
    if ((err as { code?: string })?.code === 'getting_started_skip') return null
    throw err
  })
  return page?.id ?? null
}
