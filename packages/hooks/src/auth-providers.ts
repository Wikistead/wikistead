// Extension point for authentication. The onRequest hook tries registered providers before the
// built-in API key and OIDC paths. A provider returns null if it cannot handle the token. With an
// empty list, only the built-in paths run. Nothing registers here today.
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
