// The shared parser for boolean env flags, so every flag accepts the same spellings.

const ON_VALUES = new Set(['true', '1', 'yes', 'on'])
const OFF_VALUES = new Set(['false', '0', 'no', 'off'])

/**
 * Parses a boolean environment flag. Unset or empty is off. `true/1/yes/on` and `false/0/no/off` are
 * accepted case-insensitively. Any other value throws, unless `escapeHatch` is set: flags meant to
 * let the server start despite another problem log an error and read as off instead.
 */
export function readBoolEnv(name: string, raw: string | undefined, opts: { escapeHatch?: boolean } = {}): boolean {
  if (raw === undefined || raw === '') return false
  const normalized = raw.trim().toLowerCase()
  if (ON_VALUES.has(normalized)) return true
  if (OFF_VALUES.has(normalized)) return false
  const accepted = 'true/1/yes/on (on) or false/0/no/off (off)'
  if (opts.escapeHatch) {
    console.error(
      `${name}=${raw} is not a recognized boolean value (accepted: ${accepted}); treating as off. ` +
        `This variable is a startup escape hatch, so an unrecognized value does not abort startup.`,
    )
    return false
  }
  throw new Error(`${name}=${raw} is not a recognized boolean value. Accepted: ${accepted}.`)
}

// Every boolean flag read through readBoolEnv (except escape hatches), validated once at boot. Several
// are read lazily on the request path, so without this a typo would surface as a 500 on first use
// instead of failing the deploy. The per-call reads are unchanged and nothing is cached.
//
// WIKISTEAD_SKIP_MIGRATION_GUARD and WIKISTEAD_SKIP_ENCRYPTION_KEY_GUARD are escape hatches and are
// deliberately absent. A test checks this
// list against every readBoolEnv call site, so flags read at import time are listed too.
export const KNOWN_BOOL_ENV_FLAGS = [
  'STORAGE_QUOTA_ENFORCING',
  'OIDC_ALLOW_PRIVATE_ISSUER',
  'S3_FORCE_PATH_STYLE',
  'SMTP_SECURE',
  'AI_ALLOW_CUSTOM_ENDPOINT',
  'PLATFORM_OIDC_TRUST_EMAIL',
  'WKS_SINGLE_TENANT', // tenancy-mode.ts reads it per request, so a typo must fail the boot instead
] as const

/** Called once from buildApp: throws on any unrecognized KNOWN_BOOL_ENV_FLAGS value. */
export function assertBoolEnvFlagsValid(): void {
  for (const name of KNOWN_BOOL_ENV_FLAGS) {
    readBoolEnv(name, process.env[name])
  }
}
