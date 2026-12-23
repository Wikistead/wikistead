// Publish flush. publishPage publishes the persisted draft (pages.ydoc), which lags the live doc by
// the collab store debounce, so we first ask collab to persist the live doc over Valkey pub/sub:
// publish wks:flushreq:<docName> <reqId>, then wait for wks:flushack:<reqId>. If nobody received
// the request (no collab running), there is nothing to flush.
import type IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'

// Ask collab to persist the live draft and wait for it, up to a timeout. Best-effort: on timeout or
// Valkey error we publish the debounced state. Never throws. The per-call subscriber is always closed.
export async function flushDraft(valkey: IORedis, documentName: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  const reqId = randomUUID()
  const ackChannel = `wks:flushack:${reqId}`
  const sub = valkey.duplicate()
  try {
    // Subscribe to the ack before publishing the request so we cannot miss a fast ack.
    await sub.subscribe(ackChannel)
    const received = await valkey.publish(`wks:flushreq:${documentName}`, reqId)
    if (received === 0) return // no collab listening → pages.ydoc already current
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, opts.timeoutMs ?? 1500)
      sub.on('message', () => { clearTimeout(timer); resolve() })
    })
  } catch {
    // valkey unavailable / subscribe failed: proceed with the persisted snapshot.
  } finally {
    sub.disconnect()
  }
}
