import type { FastifyReply, FastifyRequest } from 'fastify'

// `reply.hijack()` takes a response out of Fastify's lifecycle, so the `onResponse`/`onError` hooks
// that return `req.db` to the pool never run. This helper hijacks, runs the handler and releases the
// handle in a `finally`. `release()` is idempotent. Call this instead of `reply.hijack()`
// anywhere in apps/server/src.
export async function hijackWithRelease(
  req: FastifyRequest,
  reply: FastifyReply,
  handler: () => Promise<void>,
): Promise<void> {
  reply.hijack()
  try {
    await handler()
  } finally {
    await req.db.release()
  }
}
