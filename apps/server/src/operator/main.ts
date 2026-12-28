// Operator console entrypoint. An optional operator process; not needed for a single self-hosted
// install. The tenant app never imports it.
//
// Fail-closed: every input is required, so a missing JWKS, issuer, audience or allowlist stops the
// process instead of starting an unauthenticated console.
import postgres from 'postgres'
import { bootErrorTracking } from '@wikistead/hooks'
import { buildOperatorApp, type OperatorJwks } from './app.js'
import { readIntEnv } from '../env-number.js'

// Opt-in error reporting (SENTRY_DSN), before the fail-closed configuration checks below.
await bootErrorTracking('operator-console')

function required(name: string): string {
  const v = process.env[name]
  if (!v) {
    console.error(`${name} required (fail-closed: the operator console never starts half-configured)`)
    process.exit(1)
  }
  return v
}

const dbUrl = required('OPERATOR_DATABASE_URL') // operator_ro DSN, never the admin DSN (no BYPASSRLS in an HTTP workload)
const jwksRaw = required('OPERATOR_CONSOLE_JWKS') // static JWKS JSON; rotation is a redeploy, never a fetch
const subsRaw = required('OPERATOR_CONSOLE_SUBS') // comma-separated operator subject allowlist
const issuer = required('OPERATOR_CONSOLE_ISSUER') // exact `iss` required (the identity provider's issuer URL)
const audience = required('OPERATOR_CONSOLE_AUDIENCE') // exact `aud` required (the console's client id)

let jwks: OperatorJwks
try {
  jwks = JSON.parse(jwksRaw) as OperatorJwks
  if (!Array.isArray(jwks.keys) || jwks.keys.length === 0) throw new Error('no keys')
} catch {
  // error-capture: handled-by config refusal: fail-closed boot on a malformed setting, printed, and the pod does not start
  console.error('OPERATOR_CONSOLE_JWKS must be a JWKS JSON object with a non-empty "keys" array')
  process.exit(1)
}
const allowedSubs = subsRaw.split(',').map((s) => s.trim()).filter(Boolean)
if (allowedSubs.length === 0) {
  console.error('OPERATOR_CONSOLE_SUBS must contain at least one subject')
  process.exit(1)
}

const sql = postgres(dbUrl, { max: 2, onnotice: () => {} })
const app = buildOperatorApp({ sql, jwks, allowedSubs, issuer, audience })

const port = readIntEnv('PORT', process.env.PORT, 4100, { min: 0 })
app.listen({ port, host: '0.0.0.0' }).then(
  () => console.log(`operator console listening on :${port}`),
  (err) => {
    console.error(err)
    process.exit(1)
  },
)
