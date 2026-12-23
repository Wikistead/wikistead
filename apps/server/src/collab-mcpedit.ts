// Server-side dispatch for the MCP `edit_body` tool. The API never touches the Y.Doc. It asks the collab tier
// to apply the edit as a Y.Text op, over the same Valkey request/ack channel as flushDraft/restore.
//
// We publish the request on wks:mcpedit:<docName>; a collab pod elected by a per-doc lock applies it and
// publishes wks:mcpeditack:<reqId>. If the message reaches no subscribers, no collab pod is running and we
// throw a retryable error and never write from the API side.
import type IORedis from 'ioredis'
import { randomUUID } from 'node:crypto'

// Retryable: no collab pod is available or the ack timed out. Not a permission or validation error.
export class CollabUnavailableError extends Error {}

export interface McpEditDispatch {
  // 'restore_draft' is undo-only: not in any `edit_body` inputSchema, reachable only from the
  // assistant's undo endpoint (routes/ai-assistant.ts). See mcp-edit-apply.ts.
  op: 'append' | 'replace_section' | 'insert_before' | 'insert_after' | 'set_tags' | 'restore_draft'
  content: string
  heading?: string
  tags?: string[] // set_tags only
  occurrence?: number // which of several equal headings, from 1
  user: string // "user:<sub>", re-authorized on the pod side (two-sided authz)
  tenant: string
  sizeCap: number
}

// `before`/`after` are the full draft text around a successful apply, captured from the live Y.Text in
// the same transaction as the edit. Absent when `ok` is false. The assistant panel's diff preview reads them.
export interface McpEditResult { ok: boolean; error?: string; before?: string; after?: string }

// Ask a collab pod to apply the edit and wait for the result. Throws CollabUnavailableError when no pod is
// listening or the ack times out. Returns {ok:false, error} for a pod-side refusal (authz or bad input).
export async function mcpEditDraft(
  valkey: IORedis,
  documentName: string,
  edit: McpEditDispatch,
  opts: { timeoutMs?: number } = {},
): Promise<McpEditResult> {
  const reqId = randomUUID()
  const ackChannel = `wks:mcpeditack:${reqId}`
  const sub = valkey.duplicate()
  try {
    // Subscribe to the ack before publishing so a fast ack cannot be missed.
    await sub.subscribe(ackChannel)
    const payload = JSON.stringify({
      reqId, tenant: edit.tenant, user: edit.user, op: edit.op, content: edit.content,
      ...(edit.heading !== undefined ? { heading: edit.heading, occurrence: edit.occurrence } : {}), ...(edit.op === 'set_tags' ? { tags: edit.tags } : {}), sizeCap: edit.sizeCap,
    })
    const received = await valkey.publish(`wks:mcpedit:${documentName}`, payload)
    if (received === 0) throw new CollabUnavailableError('no collab pod is available to apply the edit')
    return await new Promise<McpEditResult>((resolve, reject) => {
      // Must exceed the pod-side lock TTL (MCP_EDIT_LOCK_TTL_MS = 8000 in apps/collab). The applier holds the
      // lock until it acks, so a timeout means the apply did not complete and a retry cannot double-apply an
      // `append`. A crash between store and ack is the remaining at-least-once window.
      const timer = setTimeout(() => reject(new CollabUnavailableError('timed out waiting for the collab edit ack')), opts.timeoutMs ?? 10_000)
      sub.on('message', (_ch, msg) => {
        clearTimeout(timer)
        let parsed: McpEditResult
        try { parsed = JSON.parse(msg) as McpEditResult } catch { return resolve({ ok: false, error: 'malformed ack' }) }
        // 'capacity' means the tenant's open-document cap was hit, so report it as retryable.
        if (!parsed.ok && parsed.error === 'capacity') {
          return reject(new CollabUnavailableError('the tenant is at its open-document limit; retrying after another page closes may succeed'))
        }
        resolve(parsed)
      })
    })
  } finally {
    sub.disconnect()
  }
}
