// Asks the collab servers to persist a page's live draft. pages.ydoc lags the live document by the
// collab store debounce, so whoever publishes the draft asks for a flush first, over Valkey pub/sub:
// publish wks:flushreq:<docName> <reqId>, then collect the replies on wks:flushack:<reqId>. Every
// collab server replies: once its save is done, or at once when it does not hold the page.
import type IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'

// Waits until every server that received the request has replied. The first reply is not enough: it
// usually comes from a server that does not hold the page. Best-effort: on timeout or Valkey error the
// caller goes on with the persisted state. Never throws. The per-call subscriber is always closed.
export async function flushDraft(valkey: IORedis, documentName: string, opts: { timeoutMs?: number } = {}): Promise<void> {
  const reqId = randomUUID()
  const ackChannel = `wks:flushack:${reqId}`
  const sub = valkey.duplicate()
  let timer: NodeJS.Timeout | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(resolve, opts.timeoutMs ?? 4000)
      let replies = 0
      let expected = Infinity // until the request is out, how many servers got it is unknown
      const settle = () => { if (replies >= expected) resolve() }
      sub.on('message', () => { replies++; settle() })
      const ask = async () => {
        // Subscribe before publishing the request so a fast reply is not missed.
        await sub.subscribe(ackChannel)
        expected = await valkey.publish(`wks:flushreq:${documentName}`, reqId)
        settle() // no collab running, or everyone has replied already
      }
      ask().catch(reject)
    })
  } catch {
    // valkey unavailable / subscribe failed: proceed with the persisted snapshot.
  } finally {
    clearTimeout(timer)
    sub.disconnect()
  }
}
