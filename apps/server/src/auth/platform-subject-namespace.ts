import { ACCOUNT_SUB_PREFIX, ACCOUNT_SUB_RE } from './reserved-subs.js'

// `PLATFORM_OIDC_SUBJECT_NAMESPACE=wacct_` declares that the platform IdP is the Wikistead account issuer,
// allowing subjects of the form `wacct_<uuid>` from the platform connection only. Unset (the self-host
// default), `wacct_` is refused everywhere like other reserved prefixes. Any other value is treated as
// unset and fails the boot check. Tenant OIDC, SAML, SCIM and bearer auth always refuse `wacct_`.

type Env = Record<string, string | undefined>

export function platformSubjectNamespace(env: Env = process.env): typeof ACCOUNT_SUB_PREFIX | null {
  return env.PLATFORM_OIDC_SUBJECT_NAMESPACE === ACCOUNT_SUB_PREFIX ? ACCOUNT_SUB_PREFIX : null
}

/** True only for a well-formed account subject on a deployment that declares the namespace. */
export function platformMayAssertAccountSub(sub: string, env: Env = process.env): boolean {
  return platformSubjectNamespace(env) !== null && ACCOUNT_SUB_RE.test(sub)
}

/** Boot check: a set value must be exactly the one namespace this build knows. */
export function assertPlatformSubjectNamespaceConfig(env: Env = process.env): void {
  const raw = env.PLATFORM_OIDC_SUBJECT_NAMESPACE
  if (raw === undefined || raw === '' || raw === ACCOUNT_SUB_PREFIX) return
  throw new Error(
    `PLATFORM_OIDC_SUBJECT_NAMESPACE=${JSON.stringify(raw)} is not a namespace this build knows: `
    + `set it to "${ACCOUNT_SUB_PREFIX}" (the account issuer) or leave it unset.`,
  )
}
