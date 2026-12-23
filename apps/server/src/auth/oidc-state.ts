// OIDC login state, held in Valkey between /auth/login and /auth/callback. Single-use: consumeState
// uses GETDEL so two callbacks cannot both read it.
import type IORedis from 'ioredis'
import type { SignInTestBinding } from './sign-in-test.js'
import type { ReauthBinding } from './account-issuer-proof.js'

const STATE_TTL_S = 300 // login→callback window only
const key = (state: string) => `oidcstate:${state}`

export interface OidcLoginState {
  nonce: string
  codeVerifier: string
  tenantId: string
  returnTo: string
  // The tenant's own IdP (may bootstrap the first admin) or the platform IdP (never does).
  viaTenantOidc: boolean
  // The connection this state was minted for. The callback completes only against it, so disabling
  // a connection also ends in-flight logins. Absent on legacy starts.
  connectionId?: string
  // Set when login started from an invite link, so the callback can accept it once identity is
  // proven.
  inviteToken?: string
  // Set for account linking by a signed-in member. /auth/link-callback requires the same member's
  // session, which prevents linking CSRF via a link-start URL handed to a victim.
  linkMemberSub?: string
  // Set only by the admin-gated test sign-in route. The callback shows the claims to that admin and
  // creates no session, member or seat.
  test?: SignInTestBinding
  // Set by the callback when it retries because `amr` did not meet the workspace's requirement.
  // A second shortfall ends at /login?error=second_factor_required instead of looping.
  stepUp?: true
  // Set for re-authentication. The callback signs nobody in: it checks session, subject and
  // `auth_time`, then leaves a single-use grant.
  reauth?: ReauthBinding
}

export async function saveState(valkey: IORedis, state: string, data: OidcLoginState): Promise<void> {
  await valkey.set(key(state), JSON.stringify(data), 'EX', STATE_TTL_S)
}

// Fetch and delete atomically. Null if unknown, expired or already used.
export async function consumeState(valkey: IORedis, state: string): Promise<OidcLoginState | null> {
  if (!state) return null
  const raw = await valkey.getdel(key(state))
  if (!raw) return null
  try {
    return JSON.parse(raw) as OidcLoginState
  } catch {
    return null
  }
}
