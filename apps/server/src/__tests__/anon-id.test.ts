// A pseudonymous per-session id minted into the guest token claim. The id only rides the token for now
// (attribution and presence do not read it yet), so these tests cover the mint and the claim shape.
import { describe, it, expect } from 'vitest'
import { deriveAnonId, mintGuestToken, verifyGuestToken } from '@wikistead/auth'

const cfg = { secret: process.env.GUEST_TOKEN_SECRET || 'test-secret-for-anon-id', ttlSeconds: 300 }
const args = { tenantId: 'tenant_dev', shareLinkId: 'sl1', resource: { type: 'page' as const, id: 'p1' }, capability: 'view' as const }

describe('deriveAnonId / guest anonId', () => {
  it('deriveAnonId is `anon:` + exactly 12 hex chars', () => {
    const id = deriveAnonId(cfg.secret)
    expect(id).toMatch(/^anon:[0-9a-f]{12}$/)
  })

  it('derives a unique id each time from a random nonce, not from stable input', () => {
    const ids = new Set(Array.from({ length: 50 }, () => deriveAnonId(cfg.secret)))
    expect(ids.size).toBe(50) // no collisions across 50 derives
  })

  it('mintGuestToken embeds an anonId in the claim and verify round-trips it', async () => {
    const token = await mintGuestToken(cfg, args)
    const claims = await verifyGuestToken(cfg, token)
    expect(claims.anonId).toMatch(/^anon:[0-9a-f]{12}$/)
    // The FGA principal is unchanged. anonId is metadata and grants nothing.
    expect(claims.shareLinkId).toBe('sl1')
    expect(claims.capability).toBe('view')
  })

  it('gives a new exchange a new pseudonym and keeps it across a refresh', async () => {
    const a = await verifyGuestToken(cfg, await mintGuestToken(cfg, args))
    const b = await verifyGuestToken(cfg, await mintGuestToken(cfg, args))
    expect(a.anonId).not.toBe(b.anonId) // two independent exchanges → distinct pseudonyms

    const refreshed = await verifyGuestToken(cfg, await mintGuestToken(cfg, { ...args, anonId: a.anonId }))
    expect(refreshed.anonId).toBe(a.anonId)
  })
})
