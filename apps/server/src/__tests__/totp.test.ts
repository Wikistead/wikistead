import { describe, it, expect } from 'vitest'
import {
  verifyTotp, totpCode, totpCounter, hotp, base32Encode, base32Decode, generateTotpSecret,
  constantTimeEquals, totpUri, TOTP_STEP_SECONDS,
} from '../auth/totp.js'

// RFC 6238 Appendix B: the SHA-1 seed is the ASCII string below, and the table is quoted verbatim.
const RFC_SEED = Buffer.from('12345678901234567890', 'ascii')
const RFC_SECRET = base32Encode(RFC_SEED)
// | time (s)     | TOTP (8 digits, SHA-1) |
const RFC_VECTORS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
]

describe('TOTP against RFC 6238', () => {
  it('produces the published codes at the published times', () => {
    for (const [seconds, expected] of RFC_VECTORS) {
      expect(hotp(RFC_SEED, totpCounter(seconds * 1000), 8), `RFC 6238 at t=${seconds}`).toBe(expected)
    }
  })

  it('produces the six-digit form as the tail of the eight-digit code', () => {
    // 10^6 divides 10^8, so six digits are the last six of eight.
    for (const [seconds, eight] of RFC_VECTORS) {
      expect(totpCode(RFC_SECRET, seconds * 1000), `six digits at t=${seconds}`).toBe(eight.slice(-6))
    }
  })

  it('uses the whole 64-bit counter', () => {
    // Every RFC vector has a counter below 2^32, so they cannot catch a dropped high half. Two counters
    // exactly 2^32 apart must give different codes.
    const low = 1_000
    const high = low + 0x100000000
    expect(hotp(RFC_SEED, high, 8), 'the high half of the counter reaches the HMAC')
      .not.toBe(hotp(RFC_SEED, low, 8))
  })

  it('verifies the code its own clock would produce', () => {
    const now = 1_754_400_000_000
    expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, now), now)).toBe(totpCounter(now))
  })
})

describe('verification window', () => {
  // The window is policy, so each edge is tested.
  const now = 1_754_400_000_000
  const step = TOTP_STEP_SECONDS * 1000
  const secret = generateTotpSecret()

  it('accepts one step behind and one step ahead', () => {
    expect(verifyTotp(secret, totpCode(secret, now - step), now), 'the code that just expired').toBe(totpCounter(now) - 1)
    expect(verifyTotp(secret, totpCode(secret, now + step), now), 'a phone running fast').toBe(totpCounter(now) + 1)
  })

  it('refuses two steps out, on either side', () => {
    expect(verifyTotp(secret, totpCode(secret, now - 2 * step), now), 'two steps behind').toBeNull()
    expect(verifyTotp(secret, totpCode(secret, now + 2 * step), now), 'two steps ahead').toBeNull()
  })

  it('returns the matched step', () => {
    // Enrolment stores the counter. Recomputing it could give a different value.
    const behind = verifyTotp(secret, totpCode(secret, now - step), now)
    expect(behind).toBe(totpCounter(now - step))
    expect(behind).not.toBe(totpCounter(now))
  })

  it('honours a narrower window when asked', () => {
    expect(verifyTotp(secret, totpCode(secret, now - step), now, { window: 0 }), 'window 0 takes only now').toBeNull()
    expect(verifyTotp(secret, totpCode(secret, now), now, { window: 0 })).toBe(totpCounter(now))
  })
})

describe('invalid input', () => {
  const now = 1_754_400_000_000
  const secret = generateTotpSecret()

  it('rejects wrong, short, long, non-numeric and empty codes', () => {
    // `timingSafeEqual` throws on a length mismatch, and callers expect false there.
    for (const bad of ['000000', '12345', '1234567', 'abcdef', '', '  ', '12 34 56']) {
      expect(() => verifyTotp(secret, bad, now), `"${bad}" answers rather than throws`).not.toThrow()
      expect(verifyTotp(secret, bad, now), `"${bad}" is refused`).toBeNull()
    }
  })

  it('rejects a secret that is not base32', () => {
    expect(() => verifyTotp('not!base32!', '123456', now)).not.toThrow()
    expect(verifyTotp('not!base32!', '123456', now)).toBeNull()
  })

  it('accepts a pasted code with whitespace', () => {
    const code = totpCode(secret, now)
    expect(verifyTotp(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `, now), 'pasted in two groups')
      .toBe(totpCounter(now))
  })

  it('accepts a hand-typed secret in lower-case groups', () => {
    // For users whose camera cannot read the QR code. Apps print the secret in groups of four.
    const grouped = RFC_SECRET.toLowerCase().replace(/(.{4})/g, '$1 ').trim()
    expect(totpCode(grouped, 59 * 1000)).toBe('287082')
  })
})

describe('base32', () => {
  it('round-trips, including lengths that need padding', () => {
    for (const n of [1, 2, 3, 4, 5, 10, 16, 20, 32, 64]) {
      const buf = Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255))
      expect(base32Decode(base32Encode(buf)), `${n} bytes`).toEqual(buf)
    }
  })

  it('matches RFC 4648 on the vectors everyone quotes', () => {
    // Agreeing only with this file's decoder would not be enough for authenticator apps.
    expect(base32Encode(Buffer.from('f'))).toBe('MY')
    expect(base32Encode(Buffer.from('fo'))).toBe('MZXQ')
    expect(base32Encode(Buffer.from('foo'))).toBe('MZXW6')
    expect(base32Encode(Buffer.from('foob'))).toBe('MZXW6YQ')
    expect(base32Encode(Buffer.from('fooba'))).toBe('MZXW6YTB')
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI')
  })

  it('generates distinct 20-byte secrets', () => {
    const a = generateTotpSecret()
    expect(base32Decode(a).length).toBe(20)
    expect(a).not.toBe(generateTotpSecret())
  })
})

describe('constantTimeEquals', () => {
  it('returns false on a length mismatch instead of throwing', () => {
    expect(() => constantTimeEquals('123456', '1234567')).not.toThrow()
    expect(constantTimeEquals('123456', '1234567')).toBe(false)
    expect(constantTimeEquals('123456', '123456')).toBe(true)
    expect(constantTimeEquals('123456', '123457')).toBe(false)
  })
})

describe('otpauth URI', () => {
  it('sets the issuer in both the label and the parameter', () => {
    // Older apps read the label prefix, newer ones the parameter.
    const uri = totpUri({ secret: 'JBSWY3DPEHPK3PXP', account: 'ada@example.test', issuer: 'Wikistead' })
    expect(uri.startsWith('otpauth://totp/Wikistead:ada%40example.test?'), uri).toBe(true)
    const q = new URL(uri).searchParams
    expect(q.get('issuer')).toBe('Wikistead')
    expect(q.get('secret')).toBe('JBSWY3DPEHPK3PXP')
    expect(q.get('algorithm')).toBe('SHA1')
    expect(q.get('digits')).toBe('6')
    expect(q.get('period')).toBe('30')
  })

  it('escapes an account name that would otherwise break the label', () => {
    const uri = totpUri({ secret: 'JBSWY3DPEHPK3PXP', account: 'a b/c:d', issuer: 'Wiki Stead' })
    expect(uri, 'label should be escaped').toMatch(/^otpauth:\/\/totp\/Wiki%20Stead:a%20b%2Fc%3Ad\?/)
  })
})
