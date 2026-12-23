import { describe, it, expect } from 'vitest'
import { encryptCursorId, decryptCursorId } from '../routes/opaque-cursor-id.js'

const TENANT_A = 'tenant-a'
const TENANT_B = 'tenant-b'

describe('opaque-cursor-id round trip and tamper evidence', () => {
  it('round-trips a normal id', () => {
    expect(decryptCursorId(encryptCursorId('a-space-id', TENANT_A), TENANT_A)).toBe('a-space-id')
  })

  // decryptCursorId returns '' for an encrypted empty string, so callers must compare with null.
  it('an encrypted empty string decrypts to "", not null', () => {
    const token = encryptCursorId('', TENANT_A)
    const result = decryptCursorId(token, TENANT_A)
    expect(result).toBe('')
    expect(result).not.toBeNull()
    expect(Boolean(result), 'a bare `if (id)` check would treat this valid result as falsy').toBe(false)
  })

  it('encrypting the same id twice yields different tokens (fresh IV)', () => {
    const a = encryptCursorId('same-id', TENANT_A)
    const b = encryptCursorId('same-id', TENANT_A)
    expect(a).not.toBe(b)
    expect(decryptCursorId(a, TENANT_A)).toBe('same-id')
    expect(decryptCursorId(b, TENANT_A)).toBe('same-id')
  })

  it('a token with a flipped byte decrypts to null', () => {
    const token = encryptCursorId('a-space-id', TENANT_A)
    const buf = Buffer.from(token, 'base64url')
    buf[0] = buf[0]! ^ 0xff
    expect(() => decryptCursorId(buf.toString('base64url'), TENANT_A)).not.toThrow()
    expect(decryptCursorId(buf.toString('base64url'), TENANT_A)).toBeNull()
  })

  it('garbage / malformed / absent input decrypts to null, never throws', () => {
    expect(decryptCursorId('not-a-valid-token-at-all', TENANT_A)).toBeNull()
    expect(decryptCursorId('', TENANT_A)).toBeNull()
    expect(decryptCursorId('!!!not-base64url!!!', TENANT_A)).toBeNull()
  })

  it('a token truncated below IV+TAG length decrypts to null', () => {
    expect(decryptCursorId(Buffer.from('short').toString('base64url'), TENANT_A)).toBeNull()
  })

  // The token must not contain or match a keyless hash of the id, which could be checked offline.
  it('md5 of the id never appears in the token', async () => {
    const { createHash } = await import('node:crypto')
    const id = 'a-known-candidate-space-id'
    const oldStyleHash = createHash('md5').update(id).digest('hex')
    const newToken = encryptCursorId(id, TENANT_A)
    expect(newToken).not.toBe(oldStyleHash)
    expect(newToken).not.toContain(oldStyleHash)
    expect(oldStyleHash).not.toContain(newToken)
  })
})

// A cursor minted under one tenant must fail to decrypt under another. Matching no rows would not be enough.
describe('opaque-cursor-id tenant-bound AAD', () => {
  it('a cursor minted for tenant A fails to decrypt under tenant B', () => {
    const token = encryptCursorId('a-space-id', TENANT_A)
    expect(decryptCursorId(token, TENANT_A)).toBe('a-space-id') // the same tenant still round-trips
    expect(decryptCursorId(token, TENANT_B)).toBeNull()
  })

  it('the empty-string boundary sentinel is tenant-bound too, not just non-empty ids', () => {
    const token = encryptCursorId('', TENANT_A)
    expect(decryptCursorId(token, TENANT_A)).toBe('')
    expect(decryptCursorId(token, TENANT_B)).toBeNull()
  })

  it('a tenant id that only shares a prefix or suffix fails to decrypt', () => {
    const token = encryptCursorId('a-space-id', TENANT_A)
    expect(decryptCursorId(token, `${TENANT_A}x`)).toBeNull()
    expect(decryptCursorId(token, TENANT_A.slice(0, -1))).toBeNull()
  })
})
