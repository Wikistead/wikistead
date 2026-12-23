/**
 * Reject a write that arrived without a body with 400 instead of crashing.
 *
 * Fastify leaves `req.body` undefined when a request has no payload, and handlers that read
 * `req.body.title` would throw and return 500. A 500 would also differ from the uniform 404 that
 * hides which pages exist. Opt-in per route, since many writes (e.g. `POST /pages/:id/publish`)
 * take no body. Only checks that a body is present, and field validation stays in the handler.
 */
export function requireBody<T>(body: T | undefined | null): T {
  if (body == null || typeof body !== 'object') {
    throw Object.assign(new Error('a request body is required'), { statusCode: 400, code: 'body_required' })
  }
  return body
}
