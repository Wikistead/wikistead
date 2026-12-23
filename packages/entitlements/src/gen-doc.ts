// Renders the plan reference from LEVER_CATALOG and UNLIMITED (the self-host column).
// `pnpm docs:check` fails on drift.

import { UNLIMITED } from './index.js'
import { LEVER_CATALOG, type LeverDoc } from './catalog.js'

// Default (UNLIMITED) value of a lever. No locale or Date use, so output is reproducible.
// Levers marked 'cloud' are unlimited in UNLIMITED but have no code by default, so they are reported as
// unavailable before looking at the unit.
function renderCommunityValue(key: string, lever: LeverDoc): string {
  if (lever.edition === 'cloud') return 'Not included'
  const v = (UNLIMITED as unknown as Record<string, unknown>)[key]
  switch (lever.unit) {
    case 'boolean':
      return v ? 'Enabled' : 'Disabled'
    case 'days':
    case 'count':
      return v === Infinity ? 'Unlimited' : String(v)
    case 'bytes':
      return v === Infinity ? 'Unlimited' : `${v} bytes`
    case 'rate': {
      const r = v as { perKey: number; perTenant: number }
      const fmt = (n: number) => (n === Infinity ? 'unlimited' : String(n))
      return `perKey ${fmt(r.perKey)}, perTenant ${fmt(r.perTenant)}`
    }
    case 'enum':
      return String(v)
    default:
      return String(v)
  }
}

const HEADER = `<!--
  AUTO-GENERATED — DO NOT EDIT BY HAND.
  Source: packages/entitlements/src/catalog.ts (LEVER_CATALOG).
  Regenerate: pnpm docs:gen · Verify (CI): pnpm docs:check
  Reference for the features and limits each plan includes.
-->`

// Deterministic: iterates LEVER_CATALOG in declaration order.
export function renderEntitlementsMarkdown(): string {
  const lines: string[] = []
  lines.push(HEADER, '', '# What each plan includes', '')
  // A docs build may drop rows and the Edition column, so the intro must not refer to specific
  // rows.
  lines.push(
    'Each row is one feature or limit a plan can include. A self-hosted installation has every',
    'feature it ships enabled or unlimited. A feature whose self-host value is "Not included" is not',
    'available there: unlimited is a ceiling on a limit, never a grant of a feature the installation',
    'does not ship.',
    'The values for each hosted plan are published separately.',
    '',
  )
  // Keep the key cell and the Edition column in this shape (`(`key`) | Cloud |`): readers match on it.
  // Hosted-plan behaviour (downgrade, per-plan caps) is documented with the hosted plans, not here.
  lines.push('| Feature | Edition | What it controls | Self-host | Enforced at |')
  lines.push('|---|---|---|---|---|')
  for (const key of Object.keys(LEVER_CATALOG)) {
    const lever = LEVER_CATALOG[key as keyof typeof LEVER_CATALOG]
    if (lever.unshipped) continue
    const cells = [
      `**${lever.title}** (\`${key}\`)`,
      lever.edition === 'cloud' ? 'Cloud' : 'All',
      lever.selfHostSummary ?? lever.summary,
      renderCommunityValue(key, lever),
      lever.selfHostEnforcedAt ?? lever.enforcedAt,
    ].map((c) => c.replace(/\|/g, '\\|'))
    lines.push(`| ${cells.join(' | ')} |`)
  }
  lines.push('')
  return lines.join('\n')
}
