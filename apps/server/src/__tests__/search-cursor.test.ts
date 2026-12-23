// Signed search cursors (HMAC only). A valid cursor round-trips its offset. Tampering or reuse in another
// scope decodes to 0 (a restart with no error), and the cursor does not show the offset in plain text.
import { describe, it, expect, beforeAll } from 'vitest'
import { encodeCursor, decodeCursor, type CursorScope } from '../search/cursor.js'

beforeAll(() => { process.env.SEARCH_CURSOR_SECRET = 'test-cursor-secret' })

const scope = (over: Partial<CursorScope> = {}): CursorScope => ({
  tenantId: 'tenant_dev', principal: 'user:alice', q: 'design docs', spaceId: 's1', ...over,
})

describe('search cursor', () => {
  it('round-trips the offset for the same scope', () => {
    const c = encodeCursor(60, scope())
    expect(decodeCursor(c, scope())).toBe(60)
  })

  it('does not contain the plain offset', () => {
    const c = encodeCursor(200, scope())
    expect(c).not.toContain('200') // the offset is base64url + HMAC
  })

  it('decodes a tampered body to 0', () => {
    const c = encodeCursor(60, scope())
    const forged = `${Buffer.from('9999').toString('base64url')}.${c.slice(c.indexOf('.') + 1)}`
    expect(decodeCursor(forged, scope())).toBe(0) // MAC was over offset 60
  })

  it('decodes a tampered signature to 0', () => {
    const c = encodeCursor(60, scope())
    expect(decodeCursor(`${c.slice(0, c.indexOf('.'))}.deadbeef`, scope())).toBe(0)
  })

  it('rejects a cursor from another query', () => {
    const c = encodeCursor(60, scope({ q: 'query A' }))
    expect(decodeCursor(c, scope({ q: 'query B' }))).toBe(0)
    expect(decodeCursor(c, scope({ q: 'query A', spaceId: 'other' }))).toBe(0) // spaceId is part of scope
  })

  it("rejects another principal's or tenant's cursor", () => {
    const c = encodeCursor(60, scope({ principal: 'user:alice' }))
    expect(decodeCursor(c, scope({ principal: 'user:mallory' }))).toBe(0)
    expect(decodeCursor(encodeCursor(60, scope({ tenantId: 'tenant_a' })), scope({ tenantId: 'tenant_b' }))).toBe(0)
    // A guest cursor is bound to its share_link principal, so a member or another link restarts at 0.
    const guestCursor = encodeCursor(60, scope({ principal: 'share_link:link-x' }))
    expect(decodeCursor(guestCursor, scope({ principal: 'user:alice' })), 'a member cannot replay a guest cursor').toBe(0)
    expect(decodeCursor(guestCursor, scope({ principal: 'share_link:link-y' })), 'nor can another link').toBe(0)
    expect(decodeCursor(guestCursor, scope({ principal: 'share_link:link-x' })), 'the same guest resumes').toBe(60)
  })

  it('decodes missing, malformed and non-positive cursors to 0', () => {
    expect(decodeCursor(undefined, scope())).toBe(0)
    expect(decodeCursor('', scope())).toBe(0)
    expect(decodeCursor('garbage', scope())).toBe(0) // no dot
    expect(decodeCursor('.sigonly', scope())).toBe(0)
    expect(decodeCursor('body.', scope())).toBe(0)
    expect(decodeCursor(encodeCursor(0, scope()), scope())).toBe(0) // 0 or negative is never a live cursor
  })
})
