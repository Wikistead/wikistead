// Forwards every catalogued domain event to the webhook outbox through one subscriber on the in-process
// bus, so new `emit` sites need no extra wiring.
//
// Once a row is in `webhook_outbox` the drain retries it until a 2xx or its attempts run out. `emit` is
// fire-and-forget, so an event can be lost if the process dies before the INSERT; types that need
// stronger delivery are enqueued inside their own transaction and skipped here.
//
// Whether a given page may be mentioned is decided by the drain at delivery time. Whether an event type
// may leave the tenant at all is decided here, through `egress.ts`, because the outbox is durable.
import type { DomainEvent } from '@wikistead/events'
import type { Sql } from 'postgres'
import { enqueueWebhookOutbox } from '../routes/webhooks.js'
import { egressVerdict } from './egress.js'

/** Event types that their call site already enqueues inside its own transaction. */
export const ENQUEUED_IN_TRANSACTION = new Set<DomainEvent['type']>(['page.published', 'api_key.revoked'])

/**
 * The event's fields minus the routing fields stored on the row. `enqueueWebhookOutbox` then applies the
 * egress filter, since not every outbox write goes through this file.
 */
export function webhookPayload(event: DomainEvent): Record<string, unknown> {
  // `occurredAt` is stamped at the write so call sites that bypass this file get it too.
  const { type: _type, tenantId: _tenantId, ...rest } = event as DomainEvent & Record<string, unknown>
  return { ...rest }
}

/** Whether the bridge should enqueue this event. Separate so it can be tested without a database. */
export function bridgeShouldEnqueue(event: DomainEvent): boolean {
  // A `drop` verdict keeps the event out of the outbox too.
  if (egressVerdict(event.type).kind === 'drop') return false
  return !ENQUEUED_IN_TRANSACTION.has(event.type)
}

/** Enqueues one event unless its call site already did. Failures propagate so they are logged. */
export async function bridgeEventToOutbox(sql: Sql, event: DomainEvent): Promise<'enqueued' | 'skipped'> {
  if (!bridgeShouldEnqueue(event)) return 'skipped'
  // Some events carry a deliverability decision taken before the tuples it depends on were deleted. It is a
  // control field and is filtered out of the payload.
  const settled =
    'pageWasDeliverable' in event && typeof event.pageWasDeliverable === 'boolean'
      ? event.pageWasDeliverable ? ('deliver' as const) : ('suppress' as const)
      : undefined
  await enqueueWebhookOutbox(sql, { tenantId: event.tenantId, eventType: event.type, payload: webhookPayload(event), settled })
  return 'enqueued'
}
