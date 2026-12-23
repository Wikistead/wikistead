import type { FastifyInstance } from 'fastify'

// Other write tools run immediately (with undo). These two wait for confirmation because they affect
// other people: a comment notifies them, and a publish is visible to existing share-link holders.
export const CONFIRM_REQUIRED_TOOLS = new Set(['create_comment', 'publish_page'])

// Uses pub/sub (as collab-mcpedit.ts does) instead of an in-process Map, because the waiting SSE request
// and the confirm POST may reach different server instances.
function channel(invocationId: string): string {
  return `wks:ai-confirm:${invocationId}`
}

type ValkeyLike = FastifyInstance['valkey']

// Waits for a matching decision from the confirm route, or declines after `timeoutMs`. The
// invocationId is an unguessable UUID; tenantId and userId are also checked, so a forged confirm from
// another user is ignored (their POST still reports success, but nothing runs).
//
// `toolCallId` is also matched: one invocation may run several confirm-required calls in sequence, so a
// late or duplicate confirm POST (e.g. a double-click) must not approve the next call.
export async function waitForConfirmation(valkey: ValkeyLike, invocationId: string, tenantId: string, userId: string, toolCallId: string, timeoutMs: number): Promise<boolean> {
  const sub = valkey.duplicate()
  try {
    await sub.subscribe(channel(invocationId))
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      sub.on('message', (_ch: string, msg: string) => {
        let parsed: { tenantId?: string; userId?: string; toolCallId?: string; proceed?: boolean } | undefined
        try {
          parsed = JSON.parse(msg)
        } catch {
          return
        }
        if (parsed?.tenantId !== tenantId || parsed?.userId !== userId || parsed?.toolCallId !== toolCallId) return
        clearTimeout(timer)
        resolve(parsed.proceed === true)
      })
    })
  } finally {
    sub.disconnect()
  }
}

// Publishes a decision and returns whether anyone was listening, so the confirm route can tell an
// expired or unknown invocation from a real one.
export async function resolveConfirmation(valkey: ValkeyLike, invocationId: string, tenantId: string, userId: string, toolCallId: string, proceed: boolean): Promise<boolean> {
  const received = await valkey.publish(channel(invocationId), JSON.stringify({ tenantId, userId, toolCallId, proceed }))
  return received > 0
}
