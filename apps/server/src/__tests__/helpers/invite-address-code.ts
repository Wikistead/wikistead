// Address proof for accepting an emailed invite with a password, for suites testing other parts of acceptance.
// Codes come from the real `requestInviteAddressCode`. The mail route is covered in invite-address-proof.test.ts.
import IORedis from 'ioredis'
import type { OpenFgaClient } from '@openfga/sdk'
import type { TenantDb } from '../../db/index.js'
import { acceptLocalInvite, requestInviteAddressCode, type InviteLog, type SeatTenant } from '../../auth/invites.js'

let shared: IORedis | null = null
/** One Valkey client per test file, on the suite's own stack (VALKEY_URL). Close it in afterAll. */
export function testValkey(): IORedis {
  shared ??= new IORedis(process.env.VALKEY_URL!, { maxRetriesPerRequest: 2 })
  return shared
}
export async function closeTestValkey(): Promise<void> {
  if (shared) await shared.quit().catch(() => {})
  shared = null
}

/** Mint the code the invited address would be mailed. Throws when the invite needs none or is dead. */
export async function addressCodeFor(db: TenantDb, tenant: { id: string; plan: string }, token: string, valkey: IORedis = testValkey()): Promise<string> {
  const r = await requestInviteAddressCode({ db, valkey }, tenant, token, true)
  if (!r.ok) throw new Error(`no address code for this invite: ${r.reason}`)
  return r.code
}

/**
 * acceptLocalInvite with the address proof. If no code can be issued (dead token, password sign-in closed),
 * accepts without one so callers see acceptLocalInvite's own refusal.
 */
export async function acceptLocalWithCode(
  deps: { db: TenantDb; fga: OpenFgaClient; log?: InviteLog; valkey?: IORedis },
  tenant: SeatTenant,
  token: string,
  password: string,
  displayName?: string,
): ReturnType<typeof acceptLocalInvite> {
  const valkey = deps.valkey ?? testValkey()
  const minted = await requestInviteAddressCode({ db: deps.db, valkey }, tenant, token, true)
  return acceptLocalInvite({ ...deps, valkey }, tenant, token, password, displayName, { code: minted.ok ? minted.code : undefined })
}
