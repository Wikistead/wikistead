// Extension point for authentication. The onRequest hook tries registered providers before the
// built-in API key path. A provider returns null if it cannot handle the token, and a token nobody
// handles is refused. Nothing registers here today.
//
// Checking that the token was meant for this application is the provider's job. One that accepts tokens
// from an issuer shared with other applications must require its own audience (RFC 8725 section 3.9), or
// a token issued for one of those applications signs its holder in here.
export interface AuthProvider {
  readonly name: string
  verify(
    token: string,
    tenantId: string,
  ): Promise<{ sub: string; groups: string[] } | null>
}

const _providers: AuthProvider[] = []

export function registerAuthProvider(provider: AuthProvider): void {
  _providers.push(provider)
}

export function getAuthProviders(): ReadonlyArray<AuthProvider> {
  return _providers
}

// Test-only: remove registered providers.
export function resetAuthProviders(): void {
  _providers.length = 0
}
