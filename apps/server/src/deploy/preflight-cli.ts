#!/usr/bin/env node
// CLI for the pre-launch deploy gate's HTTP smoke checks. Run against the new deployment before
// traffic is cut over to it.
//
//   pnpm preflight:deploy https://t1.wikistead.example \
//     [--public-page https://t1.wikistead.example/p/<id>] \
//     [--set-cookie "wks_session=...; Path=/; HttpOnly; Secure; SameSite=Lax"]   (repeatable) \
//     [--cloudflare]   (behind Cloudflare: also measure the edge: cache bypass, asset caching, no injected scripts, machine callers)
//
// Exit codes:
//   0  every row passed
//   1  a row failed
//   2  usage error
//   3  no failures, but some rows were skipped (supply the probe or verify by hand)
//
// Only HTTP-observable rows are covered. Infrastructure (OpenFGA, secrets, TLS, rate limits, backups)
// is checked by hand.
import { runHttpPreflight, formatReport, type FetchLike, type PreflightOptions } from './preflight.js'

const argv = process.argv.slice(2)
const baseUrl = argv[0]
const opts: PreflightOptions = { setCookies: [] }
for (let i = 1; i < argv.length; i++) {
  const next = argv[i + 1]
  if (argv[i] === '--public-page' && next) { opts.publicPageUrl = next; i++ }
  else if (argv[i] === '--set-cookie' && next) { opts.setCookies!.push(next); i++ }
  else if (argv[i] === '--cloudflare') { opts.cloudflare = true }
  else {
    console.error(`unknown argument: ${argv[i]}`)
    process.exit(2)
  }
}
if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
  console.error('usage: preflight:deploy <baseUrl> [--public-page <url>] [--set-cookie <line>]... [--cloudflare]')
  process.exit(2)
}

const fetchImpl: FetchLike = (url, init) => fetch(url, { redirect: init?.redirect ?? 'manual', method: init?.method, headers: init?.headers, body: init?.body })

const items = await runHttpPreflight(baseUrl, fetchImpl, opts)
const { text, allPass, skipped } = formatReport(items)
const passed = items.filter((i) => !i.verdict.skipped && i.verdict.pass).length
console.log(`Pre-launch HTTP smoke — ${baseUrl}\n`)
console.log(text)
console.log(`\n${allPass ? 'no failures' : 'some rows failed'} (${passed}/${items.length} verified as PASS${skipped ? `, ${skipped} skipped, not verified` : ''}).`)
console.log('Note: infrastructure (OpenFGA, secrets, TLS, rate limits, storage, backups, social sign-in) is not covered here; check it by hand.')
process.exit(!allPass ? 1 : skipped ? 3 : 0)
