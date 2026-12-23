// TOTP (RFC 6238) on node:crypto. Small enough not to justify a dependency, with published test vectors.
//
// SHA-1 because every authenticator app implements the default, and its collision weakness does not
// apply to HMAC. The clock is passed in so window boundaries can be tested. Replay refusal lives with
// the stored last-used counter.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** Seconds per step. 30 is the RFC's default and what every authenticator app assumes. */
export const TOTP_STEP_SECONDS = 30
/** Digits shown. 6 is the RFC's default; 8 exists and no consumer app offers it. */
export const TOTP_DIGITS = 6
/** Steps of clock skew tolerated either side; ±1 accepts a code for about 90 seconds. */
export const TOTP_WINDOW_STEPS = 1

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** A shared secret, base32 as every authenticator app expects it. 20 bytes = the RFC's SHA-1 key size. */
export function generateTotpSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes))
}

/** RFC 4648 base32, unpadded: what `otpauth://` URIs carry and what a phone accepts when typed in. */
export function base32Encode(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return out
}

/** The inverse. Accepts padding, lower case, spaces and dashes, as in a secret typed in by hand. */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase()
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx === -1) throw new Error('invalid base32')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** HOTP (RFC 4226): the counter as 8 big-endian bytes, HMAC-SHA1, dynamic truncation, modulo. */
export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const buf = Buffer.alloc(8)
  // Write the high half too. It is not always zero.
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  buf.writeUInt32BE(counter >>> 0, 4)
  const mac = createHmac('sha1', secret).update(buf).digest()
  const offset = mac[mac.length - 1]! & 0x0f
  const binary = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!
  return String(binary % 10 ** digits).padStart(digits, '0')
}

/** Which step a moment falls in. */
export const totpCounter = (nowMs: number, step = TOTP_STEP_SECONDS): number =>
  Math.floor(nowMs / 1000 / step)

/** The code for a moment, as an authenticator app would show it. */
export function totpCode(secretBase32: string, nowMs: number, digits = TOTP_DIGITS): string {
  return hotp(base32Decode(secretBase32), totpCounter(nowMs), digits)
}

/**
 * Verify a code, tolerating skew.
 *
 * Returns the matched counter, or `null`. Callers store it to refuse replays. Every candidate is
 * compared even after a match so the timing does not depend on which step matched.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  nowMs: number,
  opts: { window?: number; digits?: number; step?: number } = {},
): number | null {
  const window = opts.window ?? TOTP_WINDOW_STEPS
  const digits = opts.digits ?? TOTP_DIGITS
  const step = opts.step ?? TOTP_STEP_SECONDS
  // Strip whitespace from pasted codes. Anything that is not all digits is refused.
  const given = code.replace(/\s/g, '')
  if (!new RegExp(`^\\d{${digits}}$`).test(given)) return null

  let secret: Buffer
  try {
    secret = base32Decode(secretBase32)
  } catch {
    return null
  }

  const centre = totpCounter(nowMs, step)
  let matched: number | null = null
  for (let offset = -window; offset <= window; offset++) {
    const counter = centre + offset
    if (counter < 0) continue
    if (constantTimeEquals(hotp(secret, counter, digits), given)) matched = counter
  }
  return matched
}

/**
 * Constant-time string compare. Returns false on a length mismatch, where `timingSafeEqual` would
 * throw. The codes are fixed-length, so length reveals nothing.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

/**
 * The `otpauth://` URI a QR code carries. `issuer` appears as both the label prefix (older apps) and a
 * parameter (current apps).
 */
export function totpUri(args: { secret: string; account: string; issuer: string }): string {
  const label = `${encodeURIComponent(args.issuer)}:${encodeURIComponent(args.account)}`
  const params = new URLSearchParams({
    secret: args.secret,
    issuer: args.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  })
  return `otpauth://totp/${label}?${params.toString()}`
}
