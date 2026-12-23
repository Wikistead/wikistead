// Count a tenant's open documents across all collab pods, over the same Valkey request/ack channel as
// collab-flush.ts. Used by GET /billing/usage.
import type IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'

// Mirrors tenantMaxOpenDocs() in apps/collab/src/collab-config.ts. Keep the two in sync.
const TENANT_OPEN_DOC_MAX = 100_000 // a sanity ceiling, not an expected real value
export function tenantMaxOpenDocs(): number | null {
  const raw = process.env.TENANT_MAX_OPEN_DOCS
  if (raw == null || raw === '') return null
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n <= 0 || n > TENANT_OPEN_DOC_MAX) return null
  return n
}

// Ask every collab pod for its open-document count for `tenantId` and sum the answers.
// `publish()` returns the number of subscribed pods, which is how many answers to wait for.
// Returns null when no pod is reachable or any pod fails to answer in time. A partial sum is never returned.
export async function fetchOpenDocumentCount(
  valkey: IORedis,
  tenantId: string,
  opts: { timeoutMs?: number } = {},
): Promise<number | null> {
  const reqId = randomUUID()
  const ackChannel = `wks:doccount-ack:${reqId}`
  const sub = valkey.duplicate()
  try {
    // Subscribe to the ack before publishing the request so a fast ack cannot be missed.
    await sub.subscribe(ackChannel)
    const podsListening = await valkey.publish(`wks:doccount-req:${reqId}`, JSON.stringify({ tenantId }))
    if (podsListening === 0) return null // no collab pod reachable at all
    let sum = 0
    let received = 0
    return await new Promise<number | null>((resolve) => {
      // An incomplete round resolves null, so a partial sum is never reported.
      const timer = setTimeout(() => resolve(received >= podsListening ? sum : null), opts.timeoutMs ?? 1500)
      sub.on('message', (_ch, msg) => {
        // This callback runs outside the try/catch, so a malformed ack must not throw here.
        let parsed: { count: number }
        try {
          parsed = JSON.parse(msg) as { count: number }
        } catch {
          return // not counted, so the round times out as incomplete
        }
        if (!Number.isFinite(parsed.count)) return // a non-numeric count must not poison `sum` into NaN
        sum += parsed.count
        if (++received >= podsListening) {
          clearTimeout(timer)
          resolve(sum)
        }
      })
    })
  } catch {
    // Valkey unavailable: report unknown, never 0 or a 500.
    return null
  } finally {
    sub.disconnect()
  }
}
