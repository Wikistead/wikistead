// The operator break-glass ledger console: a separate Fastify app, never mounted on the tenant app.
// Self-hosted installs use the CLI (operator-ledger-cli.ts). Reads go through an operator_ro connection
// (no BYPASSRLS), never the admin DSN.
//
// Auth is defense in depth behind an identity-aware proxy, since port-forwarding bypasses the proxy:
// a signed token verified against a fixed JWKS, with exact `iss` and `aud` matches, then the sub
// against OPERATOR_CONSOLE_SUBS. The issuer/audience checks matter because the IdP signs tokens for
// other apps with the same key and `sub`. 401/403 responses carry no detail.
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { captureFastifyErrors } from '@wikistead/hooks'
import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto'
import type postgres from 'postgres'
import { readOperatorChain } from '../audit/operator-ledger.js'

// Fixed-JWKS compact-JWS verification, node:crypto only.
// Supports RS256 and ES256 (the two algs operator IdPs/proxies emit). Everything else is rejected,
// including `none` and the HS* family (which would turn the public jwks into a symmetric secret).
// The JWKS is fixed configuration: key rotation is a redeploy, never a fetch.

export interface OperatorJwks { keys: Array<Record<string, unknown>> }

/** What the console requires of a token besides its signature: the issuer it was minted by and the audience it was minted for, each an exact match. */
export interface OperatorTokenExpectations { issuer: string; audience: string }

const ALGS: Record<string, { kty: string; pad?: 'ieee-p1363' }> = {
  RS256: { kty: 'RSA' },
  ES256: { kty: 'EC', pad: 'ieee-p1363' },
}

function b64urlJson(part: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

// Import every usable JWKS key once at boot. A malformed key fails closed (skipped).
function importKeys(jwks: OperatorJwks): Array<{ kid: string | undefined; kty: string; key: KeyObject }> {
  const out: Array<{ kid: string | undefined; kty: string; key: KeyObject }> = []
  for (const jwk of jwks.keys ?? []) {
    try {
      const key = createPublicKey({ key: jwk as never, format: 'jwk' })
      out.push({ kid: typeof jwk.kid === 'string' ? jwk.kid : undefined, kty: String(jwk.kty ?? ''), key })
    } catch {
      /* fail closed: an unparseable key simply never verifies anything */
    }
  }
  return out
}

// Returns the verified `sub`, or null for any defect (format, alg, signature, exp, issuer, audience, missing sub).
export function verifyOperatorToken(token: string, jwks: OperatorJwks, expected: OperatorTokenExpectations, nowSec = Math.floor(Date.now() / 1000)): string | null {
  // An empty expectation would make `payload.iss === ''` pass for a token that has none, so nothing is verified.
  if (!expected.issuer || !expected.audience) return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const header = b64urlJson(parts[0]!)
  const payload = b64urlJson(parts[1]!)
  if (!header || !payload) return null
  const alg = typeof header.alg === 'string' ? header.alg : ''
  const spec = ALGS[alg]
  if (!spec) return null // `none`, HS*, and anything unexpected: rejected
  const keys = importKeys(jwks).filter((k) => k.kty === spec.kty)
  const kid = typeof header.kid === 'string' ? header.kid : undefined
  const candidates = kid ? keys.filter((k) => k.kid === kid) : keys
  if (candidates.length === 0) return null
  const data = Buffer.from(`${parts[0]}.${parts[1]}`)
  let sig: Buffer
  try {
    sig = Buffer.from(parts[2]!, 'base64url')
  } catch {
    return null
  }
  const ok = candidates.some((k) => {
    try {
      return cryptoVerify(
        'sha256',
        data,
        spec.pad ? { key: k.key, dsaEncoding: spec.pad } : k.key,
        sig,
      )
    } catch {
      return false
    }
  })
  if (!ok) return null
  const exp = typeof payload.exp === 'number' ? payload.exp : null
  if (exp === null || nowSec >= exp) return null // exp is required: no non-expiring operator tokens
  // Exact string comparison, never a prefix or a substring. `aud` may be a string or an array (RFC 7519), and an array must contain the audience.
  if (payload.iss !== expected.issuer) return null
  const aud = payload.aud
  if (!(aud === expected.audience || (Array.isArray(aud) && aud.includes(expected.audience)))) return null
  const sub = typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null
  return sub
}

// ---- the console app ----------------------------------------------------------------------------

export interface OperatorConsoleOpts {
  sql: postgres.Sql // an operator_ro connection (role-scoped SELECT on the ledger, INSERT on the access log)
  // Bearer token verified against a configured JWKS. Required unless `auth` replaces it.
  jwks?: OperatorJwks // fixed verification keys (env JSON, never fetched)
  allowedSubs?: string[] // OPERATOR_CONSOLE_SUBS
  issuer?: string // OPERATOR_CONSOLE_ISSUER: the exact `iss` a token must carry
  audience?: string // OPERATOR_CONSOLE_AUDIENCE: the exact `aud` a token must carry
  now?: () => number // seconds (test seam for exp checks)
  // Alternative operator authentication (e.g. a browser sign-in). When set, the Bearer/JWKS check is not built.
  auth?: OperatorAuthStrategy
  // Adds read-only panels behind the same authentication and access log. Unset, only the ledger is served.
  extend?: (app: FastifyInstance, ctx: OperatorConsoleContext) => void | Promise<void>
}

/**
 * A replacement for the console's Bearer check. `install` runs on the root app before any route is declared, so its
 * hooks cover the ledger routes and every extension. It may also declare sign-in routes. `requireOperator` either
 * replies itself and returns undefined, or returns the operator principal.
 */
export interface OperatorAuthStrategy {
  install: (app: FastifyInstance) => void
  requireOperator: (req: FastifyRequest, reply: FastifyReply) => Promise<string | undefined>
}

/** What an extension may use: the console's own operator check and access log, and its read-only connection. */
export interface OperatorConsoleContext {
  sql: postgres.Sql
  /** Replies 401/403 itself and returns undefined, or returns the verified operator subject. */
  requireOperator: (req: FastifyRequest, reply: FastifyReply) => Promise<string | undefined>
  /**
   * Appends one row to the console's access log (`path` is a route name, never a query string). `target` names the one workspace or
   * account the view was about (`workspace:<uuid>` | `account:<uuid>`). An aggregate view passes none.
   */
  logAccess: (sub: string, path: string, target?: string) => Promise<void>
}

interface LedgerRow {
  seq: string | number
  actor: string
  action: string
  target: string
  at: string
  prev_hash: string
  hash: string
}

// The default check: `Authorization: Bearer <JWT>` against the configured JWKS, then the sub against the allowlist.
function bearerOperatorCheck(opts: OperatorConsoleOpts): OperatorAuthStrategy['requireOperator'] {
  const allowed = new Set(opts.allowedSubs ?? [])
  const expected: OperatorTokenExpectations = { issuer: opts.issuer ?? '', audience: opts.audience ?? '' }
  const jwks: OperatorJwks = opts.jwks ?? { keys: [] }
  return async (req, reply) => {
    const auth = req.headers.authorization
    const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined
    const sub = token ? verifyOperatorToken(token, jwks, expected, opts.now?.()) : null
    if (!sub) {
      await reply.code(401).send({})
      return undefined
    }
    if (!allowed.has(sub)) {
      await reply.code(403).send({})
      return undefined
    }
    return sub
  }
}

export function buildOperatorApp(opts: OperatorConsoleOpts): FastifyInstance {
  if (!opts.auth && (!opts.issuer || !opts.audience)) throw new Error('the operator console requires an issuer and an audience (fail-closed)')
  const app = Fastify({ logger: false })
  captureFastifyErrors(app) // a 5xx thrown out of a route is reported. This app has no logger to see it

  // The replacement strategy's hooks go on first, on the root, so nothing declared below escapes them.
  if (opts.auth) opts.auth.install(app)

  // Liveness probe only: no auth, no data.
  app.get('/healthz', async () => ({ ok: true }))

  // Auth for everything else. The verified sub rides the request for the access log.
  const requireOperator = opts.auth ? opts.auth.requireOperator : bearerOperatorCheck(opts)

  // Every read is recorded in a separate append-only access log, outside the hash chain, so routine
  // views do not bury break-glass entries. The console has no ledger write access.
  const logAccess = async (sub: string, path: string, target?: string): Promise<void> => {
    await opts.sql`INSERT INTO operator_console_access_log (sub, path, target) VALUES (${sub}, ${path}, ${target ?? null})`
  }

  // Paged, newest-first view (a thin SELECT; the full-scan verify path stays readOperatorChain).
  app.get<{ Querystring: { limit?: string; before?: string } }>('/ledger', async (req, reply) => {
    const sub = await requireOperator(req, reply)
    if (!sub) return
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200)
    const before = Number(req.query.before)
    const rows = Number.isFinite(before)
      ? await opts.sql<LedgerRow[]>`SELECT seq, actor, action, target, at, prev_hash, hash FROM operator_audit_log WHERE seq < ${before} ORDER BY seq DESC LIMIT ${limit}`
      : await opts.sql<LedgerRow[]>`SELECT seq, actor, action, target, at, prev_hash, hash FROM operator_audit_log ORDER BY seq DESC LIMIT ${limit}`
    await logAccess(sub, '/ledger')
    return {
      entries: rows.map((r) => ({
        seq: Number(r.seq),
        actor: r.actor,
        action: r.action,
        target: r.target,
        at: r.at,
        prevHash: r.prev_hash,
        hash: r.hash,
      })),
    }
  })

  // Chain verification shares readOperatorChain/verifyAuditChain with the CLI.
  app.get('/ledger/verify', async (req, reply) => {
    const sub = await requireOperator(req, reply)
    if (!sub) return
    const { entries, verdict } = await readOperatorChain(opts.sql)
    await logAccess(sub, '/ledger/verify')
    return { count: entries.length, tailHash: entries.at(-1)?.hash ?? null, verdict }
  })

  if (opts.extend) {
    // Registered through a plugin so the extension's routes share this app's hooks but cannot replace the routes above.
    const ctx: OperatorConsoleContext = { sql: opts.sql, requireOperator, logAccess }
    app.register(async (scope) => { await opts.extend!(scope, ctx) })
  }

  return app
}
