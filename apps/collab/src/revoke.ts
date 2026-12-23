// Disconnecting guests when their share link is revoked: parsing the signal and choosing the
// connections. The Valkey subscription is in index.ts.

// `context` is the AuthResult from onAuthenticate (authenticate.ts).
export interface ConnectionLike {
  context?: { principal?: { kind?: string; shareLinkId?: string } } | null
  close: () => void
}

// Only guests on the revoked link are selected. Members and guests on other links are untouched.
export function selectGuestConnectionsToClose<C extends ConnectionLike>(
  connections: C[],
  shareLinkId: string,
): C[] {
  if (!shareLinkId) return []
  return connections.filter((c) => {
    const p = c.context?.principal
    return p?.kind === 'guest' && p.shareLinkId === shareLinkId
  })
}

// Returns null for a malformed payload so a bad message never closes anything or throws.
export function parseRevokeMessage(raw: string): { shareLinkId: string } | null {
  try {
    const v = JSON.parse(raw) as unknown
    if (v && typeof v === 'object' && typeof (v as { shareLinkId?: unknown }).shareLinkId === 'string') {
      const shareLinkId = (v as { shareLinkId: string }).shareLinkId
      if (shareLinkId) return { shareLinkId }
    }
  } catch {
    /* malformed payload, ignore */
  }
  return null
}

// The documents map shape the revoke handler walks: `server.documents` in index.ts.
export interface DocumentLike<C extends ConnectionLike = ConnectionLike> {
  getConnections: () => C[]
}

export const REVOKE_CHANNEL_PREFIX = 'wks:revoke:'

// The tenant a revoke channel addresses: `wks:revoke:t:<tenantId>`. The older per-resource form
// `wks:revoke:t:<tenantId>:p:<resourceId>` is accepted and treated as tenant-wide. Otherwise null.
export function parseRevokeChannelTenant(channel: string): string | null {
  if (!channel.startsWith(REVOKE_CHANNEL_PREFIX)) return null
  const rest = channel.slice(REVOKE_CHANNEL_PREFIX.length)
  const legacy = /^t:(.+?):p:.+$/.exec(rest)
  if (legacy) return legacy[1]
  const tenant = /^t:([^:]+)$/.exec(rest)
  return tenant ? tenant[1] : null
}

// Closes every guest on the revoked link in every room of the tenant, and returns them. All rooms,
// not just the link's own, because a folder or space link's guests sit in the rooms of the pages it reaches,
// so they are matched by link id. A failing close is logged and does not stop the rest.
export function closeRevokedGuestConnections<C extends ConnectionLike>(
  documents: Map<string, DocumentLike<C>>,
  channel: string,
  data: string,
): C[] {
  const tenantId = parseRevokeChannelTenant(channel)
  if (!tenantId) return []
  const msg = parseRevokeMessage(data)
  if (!msg) return []
  const roomPrefix = `t:${tenantId}:p:`
  const closed: C[] = []
  documents.forEach((document, documentName) => {
    if (!documentName.startsWith(roomPrefix)) return
    for (const conn of selectGuestConnectionsToClose(document.getConnections(), msg.shareLinkId)) {
      try {
        conn.close() // unsynced edits are discarded, and the reconnect is refused
        closed.push(conn)
      } catch (err) {
        console.error(`[revoke:close] failed for ${documentName}:`, err)
      }
    }
  })
  return closed
}
