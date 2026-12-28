// Rules shared by both routes that edit an OIDC connection (/admin/connections and /admin/oidc).

export interface StoredClient { issuer: string; client_id: string }

/** True when an edit points the connection at another issuer, or at another client of the same one. */
export function changesClient(stored: StoredClient, next: { issuer: string; clientId: string }): boolean {
  return next.issuer !== stored.issuer || next.clientId !== stored.client_id
}

/**
 * A stored secret belongs to the issuer and client it was entered for, so it never carries over to
 * another: the next sign-in would send it there. `null` states that the new client is a public one.
 */
export function requireSecretForNewClient(
  stored: StoredClient, next: { issuer: string; clientId: string; clientSecret?: string | null },
): void {
  if (!changesClient(stored, next) || next.clientSecret === null || next.clientSecret) return
  throw Object.assign(
    new Error('clientSecret is required when changing the issuer or client id: a stored secret never carries over to another one'),
    { statusCode: 400, code: 'client_secret_required' })
}
