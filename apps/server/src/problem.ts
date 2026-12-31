import type { FastifyReply } from 'fastify'

// Error bodies are RFC 9457 problem documents (`application/problem+json`):
//   { type, title, status, detail, code, error, ...extras }
// `code` is the stable machine-readable key, `type` links its docs and `detail` is the human sentence.
// `error` is a deprecated copy of `detail` kept for older clients.

export const PROBLEM_CONTENT_TYPE = 'application/problem+json'
export const PROBLEM_TYPE_BASE = 'https://docs.wikistead.com/reference/errors/'

// Fallback `code` derived from the status, for routes that do not pass their own.
const DEFAULT_CODE_BY_STATUS: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  402: 'payment_required',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  406: 'not_acceptable',
  408: 'request_timeout',
  409: 'conflict',
  410: 'gone',
  412: 'precondition_failed',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable',
  423: 'locked',
  428: 'precondition_required',
  429: 'rate_limited',
  500: 'internal_error',
  501: 'not_implemented',
  502: 'bad_gateway',
  503: 'unavailable',
  504: 'gateway_timeout',
}

export function defaultProblemCode(status: number): string {
  return DEFAULT_CODE_BY_STATUS[status] ?? (status >= 500 ? 'internal_error' : 'bad_request')
}

// Legacy `{ error: 'some_code' }` bodies put the machine key in `error`, so a code-shaped string is reused.
const CODE_SHAPE = /^[a-z][a-z0-9_]*$/
/** Whether an error's `code` is one of ours. Those of libraries (`23505`, `ECONNREFUSED`) have another shape. */
export const isProblemCode = (code: unknown): code is string => typeof code === 'string' && CODE_SHAPE.test(code)
export function codeFromLegacyError(error: unknown, status: number): string {
  return isProblemCode(error) ? error : defaultProblemCode(status)
}

// `title` is fixed per code: the code with its underscores read as spaces, first letter capitalised.
export function problemTitle(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').trim()
  return words.length === 0 ? 'Error' : words.charAt(0).toUpperCase() + words.slice(1)
}

export interface ProblemBody {
  type: string
  title: string
  status: number
  detail: string
  code: string
  error: string
  [extra: string]: unknown
}

const RESERVED = new Set(['type', 'title', 'status', 'detail', 'code', 'error'])

export function problemBody(status: number, code: string, detail: string, extras?: Record<string, unknown>): ProblemBody {
  const body: ProblemBody = {
    type: `${PROBLEM_TYPE_BASE}#${code}`,
    title: problemTitle(code),
    status,
    detail,
    code,
    error: detail,
  }
  if (extras) {
    for (const [k, v] of Object.entries(extras)) {
      // extensions may not shadow the standard members
      if (!RESERVED.has(k)) body[k] = v
    }
  }
  return body
}

/**
 * Send a problem+json error. `code` is the stable machine key and `detail` the human sentence (also sent as
 * the legacy `error` member). `extras` are extension members.
 */
export function problem(reply: FastifyReply, status: number, code: string, detail: string, extras?: Record<string, unknown>): FastifyReply {
  return reply.code(status).type(PROBLEM_CONTENT_TYPE).send(problemBody(status, code, detail, extras))
}

/** `problem()` for a legacy call site that has no `code` of its own: the status default (or a code-shaped `error`). */
export function problemFromLegacy(reply: FastifyReply, status: number, detail: string, extras?: Record<string, unknown>): FastifyReply {
  return problem(reply, status, codeFromLegacyError(detail, status), detail, extras)
}

export interface TooManyRequestsInput {
  /** which limit tripped (`rate_limited`, `search_rate`, `invite_rate_limited`, `factor_locked`, ...) */
  code?: string
  /** whole seconds until the caller may retry (RFC 9110 delay-seconds) */
  retryAfterS: number
  detail?: string
  extras?: Record<string, unknown>
}

/**
 * Send a 429 with `Retry-After` in whole seconds (at least 1). The draft `RateLimit*` and
 * `X-RateLimit-*` headers are not emitted.
 */
export function tooManyRequests(reply: FastifyReply, input: TooManyRequestsInput): FastifyReply {
  const retryAfterS = Number.isFinite(input.retryAfterS) ? Math.max(1, Math.ceil(input.retryAfterS)) : 1
  reply.header('Retry-After', String(retryAfterS))
  return problem(reply, 429, input.code ?? 'rate_limited', input.detail ?? 'too many requests; try again later', input.extras)
}
