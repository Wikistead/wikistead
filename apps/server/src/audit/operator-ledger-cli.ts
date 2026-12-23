// Read, verify and export the operator ledger: `pnpm --filter @wikistead/server ledger:verify [--json]`.
// A CLI with no HTTP route, because only operators with the admin connection string may read it.
// --json prints one entry per line followed by a verdict line.
// Exit code 0 = chain verified; 1 = chain broken; 2 = execution error.
import postgres from 'postgres'
import { readOperatorChain } from './operator-ledger.js'
import { bootErrorTracking } from '@wikistead/hooks'

export function formatLedger(
  result: Awaited<ReturnType<typeof readOperatorChain>>,
  json: boolean,
): { lines: string[]; ok: boolean } {
  const { entries, verdict } = result
  const ok = verdict.valid
  if (json) {
    const lines = entries.map((e) => JSON.stringify(e))
    lines.push(JSON.stringify({ verdict }))
    return { lines, ok }
  }
  const lines: string[] = []
  lines.push(`operator ledger: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`)
  for (const e of entries) {
    lines.push(`#${e.seq}  ${e.at}  ${e.actor}  ${e.action}  ${e.target || '-'}`)
  }
  lines.push(
    ok
      ? `chain VERIFIED (${entries.length} entries, tail hash ${entries.at(-1)?.hash.slice(0, 12) ?? '-'})`
      : `chain BROKEN at index ${String(verdict.brokenAt ?? '?')} (${verdict.reason ?? 'unknown'}) — entries at or after this point cannot be trusted`,
  )
  return { lines, ok }
}

// Guarded so importing formatLedger from tests does not run the CLI.
const isMain = process.argv[1]?.endsWith('operator-ledger-cli.ts') || process.argv[1]?.endsWith('operator-ledger-cli.js')
if (isMain) {
  await bootErrorTracking('job:operator-ledger-cli') // before anything the run can fail on
  const url = process.env.DATABASE_ADMIN_URL
  if (!url) {
    console.error('DATABASE_ADMIN_URL required (the ledger is operator/admin-only; the app role has no access)')
    process.exit(2)
  }
  const sql = postgres(url, { max: 1, onnotice: () => {} })
  try {
    const result = await readOperatorChain(sql)
    const { lines, ok } = formatLedger(result, process.argv.includes('--json'))
    for (const l of lines) console.log(l)
    process.exit(ok ? 0 : 1)
  } catch (e) {
    // error-capture: handled-by operator CLI: printed to the operator running it, exit 2
    console.error('ledger read failed:', e instanceof Error ? e.message : e)
    process.exit(2)
  } finally {
    await sql.end()
  }
}
