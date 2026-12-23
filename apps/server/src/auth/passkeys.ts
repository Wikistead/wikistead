// Passkey storage and ceremonies. Verification is left to @simplewebauthn/server. The RP ID is derived
// here only: a credential created under one RP ID cannot be used under another.
import type IORedis from 'ioredis'
import { randomBytes } from 'node:crypto'
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server'
import type { TenantDb } from '../db/index.js'
import { productName } from '../product-name.js'

/**
 * The Relying Party ID: the request's host without the port. Moving a tenant to another domain
 * invalidates its enrolled passkeys.
 */
export const rpIdFromHost = (host: string | undefined): string => (host ?? '').split(':')[0] ?? ''

/** The full origin the browser will claim, which the library checks the assertion against. */
export const originFromHost = (host: string | undefined): string =>
  `${process.env.NODE_ENV === 'production' ? 'https' : 'http'}://${host ?? ''}`

// Challenges are single-use and kept in Valkey with a TTL, so a captured response cannot be replayed.
const CHALLENGE_TTL_S = 300
const key = (tenantId: string, sub: string) => `passkeychal:${tenantId}:${sub}`

export async function putChallenge(valkey: IORedis, tenantId: string, sub: string, challenge: string): Promise<void> {
  await valkey.set(key(tenantId, sub), challenge, 'EX', CHALLENGE_TTL_S)
}

/** Read and delete atomically (GETDEL), so two requests cannot both use one challenge. */
export async function takeChallenge(valkey: IORedis, tenantId: string, sub: string): Promise<string | null> {
  return valkey.getdel(key(tenantId, sub))
}

export type StoredPasskey = {
  factorId: string
  credentialId: string
  publicKey: string
  signCount: number
  transports: string[]
  rpId: string
}

/** Every passkey this member holds, confirmed or not. */
export async function passkeysFor(db: TenantDb, memberSub: string): Promise<StoredPasskey[]> {
  const rows = await db.sql<{
    factor_id: string; credential_id: string; public_key: string; sign_count: string; transports: string[]; rp_id: string
  }[]>`
    SELECT p.factor_id, p.credential_id, p.public_key, p.sign_count::text, p.transports, p.rp_id
    FROM member_passkeys p JOIN member_factors f ON f.id = p.factor_id
    WHERE f.member_sub = ${memberSub}`
  return rows.map((r) => ({
    factorId: r.factor_id,
    credentialId: r.credential_id,
    publicKey: r.public_key,
    signCount: Number(r.sign_count),
    transports: r.transports,
    rpId: r.rp_id,
  }))
}

/**
 * Registration options, with the challenge stored. `excludeCredentials` stops an authenticator from
 * making a second credential. Attachment is unconstrained so both phones and security keys work.
 */
export async function passkeyRegistrationOptions(
  deps: { db: TenantDb; valkey: IORedis },
  args: { tenantId: string; memberSub: string; memberName: string; host: string | undefined },
) {
  const held = await passkeysFor(deps.db, args.memberSub)
  const options = await generateRegistrationOptions({
    rpName: productName(),
    rpID: rpIdFromHost(args.host),
    // Random instead of the sub, because it is stored on the device and shown by some password managers.
    userID: randomBytes(32),
    userName: args.memberName,
    attestationType: 'none', // authenticator models are not vetted
    excludeCredentials: held.map((p) => ({ id: p.credentialId, transports: p.transports as never })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  })
  await putChallenge(deps.valkey, args.tenantId, args.memberSub, options.challenge)
  return options
}

export type VerifiedPasskey = {
  credentialId: string
  publicKey: string
  signCount: number
  transports: string[]
  rpId: string
}

/** Returns null when the response does not verify. The challenge is consumed either way. */
export async function verifyPasskeyRegistration(
  deps: { valkey: IORedis },
  args: { tenantId: string; memberSub: string; host: string | undefined; response: RegistrationResponseJSON },
): Promise<VerifiedPasskey | null> {
  const expectedChallenge = await takeChallenge(deps.valkey, args.tenantId, args.memberSub)
  if (!expectedChallenge) return null
  const rpID = rpIdFromHost(args.host)
  try {
    const verified = await verifyRegistrationResponse({
      response: args.response,
      expectedChallenge,
      expectedOrigin: originFromHost(args.host),
      expectedRPID: rpID,
      requireUserVerification: false,
    })
    if (!verified.verified || !verified.registrationInfo) return null
    const c = verified.registrationInfo.credential
    return {
      credentialId: c.id,
      publicKey: Buffer.from(c.publicKey).toString('base64url'),
      signCount: c.counter,
      transports: (args.response.response.transports ?? []) as string[],
      rpId: rpID,
    }
  } catch {
    // A malformed or mismatched response is a failed verification and must not surface as a server error.
    return null
  }
}

/** Attach the verified credential to a factor row. */
export async function storePasskey(
  db: TenantDb,
  args: { tenantId: string; factorId: string; passkey: VerifiedPasskey },
): Promise<void> {
  await db.sql`
    INSERT INTO member_passkeys (factor_id, tenant_id, credential_id, public_key, sign_count, transports, rp_id)
    VALUES (${args.factorId}, ${args.tenantId}, ${args.passkey.credentialId}, ${args.passkey.publicKey},
            ${args.passkey.signCount}, ${args.passkey.transports}, ${args.passkey.rpId})`
}

/** How many members hold a confirmed passkey that a move to `newRpId` would invalidate. */
export async function passkeysStrandedBy(db: TenantDb, newRpId: string): Promise<number> {
  const [row] = await db.sql<[{ n: number }?]>`
    SELECT count(DISTINCT f.member_sub)::int AS n
    FROM member_passkeys p JOIN member_factors f ON f.id = p.factor_id
    WHERE f.confirmed_at IS NOT NULL AND p.rp_id <> ${newRpId}`
  return row?.n ?? 0
}

// Sign-in

/**
 * The assertion challenge is keyed by the sign-in receipt: there is no session yet, and the request
 * body must not decide whose challenge it is.
 */
const authKey = (sid: string) => `passkeyauth:${sid}`

export async function putAuthChallenge(valkey: IORedis, receiptSid: string, challenge: string): Promise<void> {
  await valkey.set(authKey(receiptSid), challenge, 'EX', CHALLENGE_TTL_S)
}

/** Single-use, like `takeChallenge`. */
export async function takeAuthChallenge(valkey: IORedis, receiptSid: string): Promise<string | null> {
  return valkey.getdel(authKey(receiptSid))
}

/** Assertion options naming the credentials this member holds. */
export async function passkeyAuthenticationOptions(
  deps: { db: TenantDb; valkey: IORedis },
  args: { memberSub: string; host: string | undefined; receiptSid: string },
) {
  const held = (await passkeysFor(deps.db, args.memberSub)).filter((p) => p.rpId === rpIdFromHost(args.host))
  const options = await generateAuthenticationOptions({
    rpID: rpIdFromHost(args.host),
    // A credential made under another host cannot answer here, so do not offer it.
    allowCredentials: held.map((p) => ({ id: p.credentialId, transports: p.transports as never })),
    userVerification: 'preferred',
  })
  await putAuthChallenge(deps.valkey, args.receiptSid, options.challenge)
  return options
}

/**
 * Whether a sign counter of `next` may follow `stored`. Going backwards suggests a cloned
 * authenticator. Equal is accepted because many platform authenticators always report 0.
 */
export const counterAcceptable = (stored: number, next: number): boolean => next >= stored

/**
 * Options for proving possession of the passkey being removed. Only that credential is allowed, so
 * one key cannot authorise removing another.
 */
export async function passkeyRemovalOptions(
  deps: { db: TenantDb; valkey: IORedis },
  args: { tenantId: string; memberSub: string; factorId: string; host: string | undefined },
) {
  const stored = (await passkeysFor(deps.db, args.memberSub)).find((p) => p.factorId === args.factorId)
  if (!stored) return null
  const options = await generateAuthenticationOptions({
    rpID: rpIdFromHost(args.host),
    allowCredentials: [{ id: stored.credentialId, transports: stored.transports as never }],
    userVerification: 'preferred',
  })
  await putChallenge(deps.valkey, args.tenantId, args.memberSub, options.challenge)
  // Return the library's options whole. Rebuilding them drops `type: 'public-key'` from each allowed
  // credential, and the browser then rejects the call.
  return options
}

/** Verify an assertion offered as proof for removing `factorId`. It must use that factor's key. */
export async function verifyPasskeyForRemoval(
  deps: { db: TenantDb; valkey: IORedis },
  args: { tenantId: string; memberSub: string; factorId: string; host: string | undefined; response: AuthenticationResponseJSON },
): Promise<boolean> {
  // Consumed even on failure.
  const expectedChallenge = await takeChallenge(deps.valkey, args.tenantId, args.memberSub)
  if (!expectedChallenge) return false
  const stored = (await passkeysFor(deps.db, args.memberSub)).find((p) => p.factorId === args.factorId)
  if (!stored || stored.credentialId !== args.response?.id) return false
  try {
    const verified = await verifyAuthenticationResponse({
      response: args.response,
      expectedChallenge,
      expectedOrigin: originFromHost(args.host),
      expectedRPID: rpIdFromHost(args.host),
      credential: {
        id: stored.credentialId,
        publicKey: Buffer.from(stored.publicKey, 'base64url'),
        counter: stored.signCount,
        transports: stored.transports as never,
      },
      requireUserVerification: false,
    })
    return verified.verified === true
  } catch {
    return false
  }
}

/** Options for re-authentication. Unlike removal, any of the member's passkeys will do. */
export async function passkeyReauthOptions(
  deps: { db: TenantDb; valkey: IORedis },
  args: { tenantId: string; memberSub: string; host: string | undefined },
) {
  const stored = await passkeysFor(deps.db, args.memberSub)
  if (stored.length === 0) return null
  const options = await generateAuthenticationOptions({
    rpID: rpIdFromHost(args.host),
    allowCredentials: stored.map((p) => ({ id: p.credentialId, transports: p.transports as never })),
    userVerification: 'preferred',
  })
  await putChallenge(deps.valkey, args.tenantId, args.memberSub, options.challenge)
  // Returned whole, as in `passkeyRemovalOptions`.
  return options
}

/** Verify a re-authentication assertion against any of the member's keys. */
export async function verifyPasskeyReauth(
  deps: { db: TenantDb; valkey: IORedis },
  args: { tenantId: string; memberSub: string; host: string | undefined; response: AuthenticationResponseJSON },
): Promise<boolean> {
  // Consumed even on failure.
  const expectedChallenge = await takeChallenge(deps.valkey, args.tenantId, args.memberSub)
  if (!expectedChallenge) return false
  const stored = (await passkeysFor(deps.db, args.memberSub)).find((p) => p.credentialId === args.response?.id)
  if (!stored) return false
  try {
    const verified = await verifyAuthenticationResponse({
      response: args.response,
      expectedChallenge,
      expectedOrigin: originFromHost(args.host),
      expectedRPID: rpIdFromHost(args.host),
      credential: {
        id: stored.credentialId,
        publicKey: Buffer.from(stored.publicKey, 'base64url'),
        counter: stored.signCount,
        transports: stored.transports as never,
      },
      requireUserVerification: false,
    })
    return verified.verified === true
  } catch {
    return false
  }
}

/** Check a sign-in assertion. Returns the factor it used, or null. */
export async function verifyPasskeyAssertion(
  deps: { db: TenantDb; valkey: IORedis },
  args: { memberSub: string; host: string | undefined; receiptSid: string; response: AuthenticationResponseJSON },
): Promise<{ factorId: string } | null> {
  const expectedChallenge = await takeAuthChallenge(deps.valkey, args.receiptSid)
  if (!expectedChallenge) return null
  const held = await passkeysFor(deps.db, args.memberSub)
  // Only this member's credentials are considered.
  const stored = held.find((p) => p.credentialId === args.response.id)
  if (!stored) return null

  try {
    const verified = await verifyAuthenticationResponse({
      response: args.response,
      expectedChallenge,
      expectedOrigin: originFromHost(args.host),
      expectedRPID: rpIdFromHost(args.host),
      credential: {
        id: stored.credentialId,
        publicKey: Buffer.from(stored.publicKey, 'base64url'),
        counter: stored.signCount,
        transports: stored.transports as never,
      },
      requireUserVerification: false,
    })
    if (!verified.verified) return null
    const next = verified.authenticationInfo.newCounter
    if (!counterAcceptable(stored.signCount, next)) return null // counter went backwards: possible clone
    if (next > stored.signCount) {
      await deps.db.sql`
        UPDATE member_passkeys SET sign_count = ${next} WHERE factor_id = ${stored.factorId}`
    }
    return { factorId: stored.factorId }
  } catch {
    return null
  }
}
