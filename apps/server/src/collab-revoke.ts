// Disconnect guests when their share link is revoked.
//
// The FGA tuple delete in revokeShareLink is what revokes access. This module only publishes a
// best-effort Valkey signal so collab can drop guests already connected on that link. If the signal
// is lost, reconnects fail the FGA check and collab's periodic re-authorization closes open
// connections, so a dropped signal only adds latency.
import type IORedis from 'ioredis'

// One channel per tenant: a link's guests can be in the room of any page the
// grant reaches (a folder's descendants, a space's pages), so collab closes matching guests in every
// room of the tenant. Keep the prefix in sync with apps/collab/src/revoke.ts.
export const REVOKE_CHANNEL_PREFIX = 'wks:revoke:'

export function revokeChannel(tenantId: string): string {
  return `${REVOKE_CHANNEL_PREFIX}t:${tenantId}`
}

// Collab closes only guest connections whose shareLinkId matches.
export interface RevokePayload {
  shareLinkId: string
}

// Publish the revoke signal. Returns the subscriber count. Valkey errors are swallowed: the
// revocation already succeeded in FGA.
export async function publishRevoke(
  valkey: IORedis,
  args: { tenantId: string; shareLinkId: string },
): Promise<number> {
  const payload: RevokePayload = { shareLinkId: args.shareLinkId }
  try {
    return await valkey.publish(revokeChannel(args.tenantId), JSON.stringify(payload))
  } catch {
    return 0 // Valkey unavailable → rely on reconnect rejection
  }
}
