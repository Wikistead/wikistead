// Renders the webhook events reference from EVENT_CATALOG. `pnpm docs:check` fails if the
// committed Markdown drifts.

import { EVENT_CATALOG } from './catalog.js'
import { EVENT_CATALOG_JA } from './catalog-ja.js'

const HEADER = `<!--
  AUTO-GENERATED — DO NOT EDIT BY HAND.
  Source: packages/events/src/catalog.ts (EVENT_CATALOG) + apps/server/src/webhooks/egress.ts.
  Regenerate: pnpm docs:gen · Verify (CI): pnpm docs:check
  Reference for the domain events delivered to webhooks and the audit log.
-->`

/**
 * What each event may send outside the tenant, from the server's `webhooks/egress.ts`. Passed in
 * because this package sits below the server. Some events are never delivered to webhooks.
 */
export type EgressSummary = Record<string, { kind: 'send' | 'drop' | 'redact'; withheld?: readonly string[] }>

// Required: a default of `{}` would show every event as delivered.
export function renderEventsMarkdown(egress: EgressSummary): string {
  const lines: string[] = []
  lines.push(HEADER, '', '# Webhook events', '')
  lines.push(
    'Every successful operation emits one of the events below. Webhooks, the audit',
    'log and compliance export are all built on them. An event carries ids, who did',
    'it and when — never page content, and never a secret.',
    '',
    'A few events stay inside your workspace and are never sent to a webhook. Sign-in',
    'attempts are one per request, so delivering them would be a firehose rather than a',
    'signal; recovery actions by our staff are not sent either, so the person who performed',
    'them is never named. The last column says what each event sends.',
    '',
    'The last column is about the kind of event. Separately, an event about one page is',
    'checked against that page when it is about to be sent: nothing is sent about a private',
    'page or about a draft that has never been published, because the id alone would say',
    'the page exists. So an event marked as sent can still be withheld for one page.',
    '',
  )
  lines.push('| Event | Description | Sent to webhooks |')
  lines.push('|---|---|---|')
  for (const key of Object.keys(EVENT_CATALOG)) {
    const desc = EVENT_CATALOG[key as keyof typeof EVENT_CATALOG].replace(/\|/g, '\\|')
    const v = egress[key]
    const sent =
      v?.kind === 'drop' ? 'No'
      : v?.kind === 'redact' && v.withheld?.length ? `Yes, without ${v.withheld.map((f) => `\`${f}\``).join(', ')}`
      : 'Yes'
    lines.push(`| \`${key}\` | ${desc} | ${sent} |`)
  }
  lines.push('')
  return lines.join('\n')
}

// Japanese edition (docs/generated/webhook-events.ja.md). Per-event text is EVENT_CATALOG_JA.
const HEADER_JA = `<!--
  AUTO-GENERATED. DO NOT EDIT BY HAND.
  Source: packages/events/src/catalog-ja.ts (EVENT_CATALOG_JA) + apps/server/src/webhooks/egress.ts.
  Regenerate: pnpm docs:gen. Verify (CI): pnpm docs:check.
-->`

const HAS_JAPANESE = /[぀-ヿ㐀-䶿一-鿿]/

export function renderEventsMarkdownJa(egress: EgressSummary): string {
  const lines: string[] = [HEADER_JA, '', '# Webhook イベント', '']
  lines.push(
    '操作が成功するたびに、下のどれかのイベントが出ます。Webhook、監査ログ、コンプライアンス向けのエクスポートは、どれもこのイベントをもとにしています。イベントに入っているのは、ID、操作した人、時刻だけです。ページの内容や秘密情報は含まれません。',
    '',
    '一部のイベントは Webhook には送られず、ワークスペースの中だけに残ります。サインインの試行はリクエストごとに 1 件出るので、Webhook に送ると数が多すぎて通知として役に立ちません。運用者が行った復旧の操作も、運用者の身元を守るため Webhook には送られません。イベントごとに何が送られるかは、右端の列を見てください。',
    '',
    '右端の列が示すのは、イベントの種類ごとの扱いです。これとは別に、ページについてのイベントは、送る直前にそのページの状態を確かめます。非公開のページや、一度も反映していない下書きについては、何も送りません。ID だけでも、そのページがあることが分かってしまうからです。そのため、右端の列で「はい」となっているイベントでも、ページによっては送られないことがあります。',
    '',
  )
  lines.push('| イベント | 説明 | Webhook への送信 |')
  lines.push('|---|---|---|')
  for (const key of Object.keys(EVENT_CATALOG)) {
    const text = (EVENT_CATALOG_JA as Record<string, string | undefined>)[key]
    if (!text || !text.trim()) throw new Error(`webhook events (ja): ${key}: empty Japanese description`)
    if (!HAS_JAPANESE.test(text)) throw new Error(`webhook events (ja): ${key}: has no Japanese text`)
    const desc = text.replace(/\|/g, '\\|')
    const v = egress[key]
    const sent =
      v?.kind === 'drop' ? 'いいえ'
      : v?.kind === 'redact' && v.withheld?.length ? `はい（${v.withheld.map((f) => `\`${f}\``).join('、')} は含まれません）`
      : 'はい'
    lines.push(`| \`${key}\` | ${desc} | ${sent} |`)
  }
  lines.push('')
  return lines.join('\n')
}
