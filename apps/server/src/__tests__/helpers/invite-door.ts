// The seeded tenant_oidc row may not survive a full run, so suites that issue invites declare their own
// (otherwise 400 no_way_in). Process-local: each file runs in its own worker.
const KEYS = ['PLATFORM_OIDC_ISSUER', 'PLATFORM_OIDC_CLIENT_ID', 'PLATFORM_OIDC_REDIRECT_URI'] as const

export function ensurePlatformDoor(): () => void {
  const saved = KEYS.map((k) => [k, process.env[k]] as const)
  process.env.PLATFORM_OIDC_ISSUER ||= 'https://platform.example'
  process.env.PLATFORM_OIDC_CLIENT_ID ||= 'wikistead'
  process.env.PLATFORM_OIDC_REDIRECT_URI ||= 'https://dev.localhost/auth/callback'
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
