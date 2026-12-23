// A copy of the group-id derivation that differed by one byte would make a store rebuild write
// memberships under ids nothing grants to.
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { groupFgaId, groupGrantee } from '@wikistead/authz'
import { groupFgaId as fromServer } from '../auth/group-sync.js'

describe('group id derivation', () => {
  it('uses a NUL separator between tenant and group name', () => {
    // Computed independently: existing stored ids were derived this way and cannot be re-hashed.
    const expected = createHash('sha256').update('tenant_dev\x00Engineering').digest('hex').slice(0, 24)
    expect(groupFgaId('tenant_dev', 'Engineering')).toBe(expected)
    const spaced = createHash('sha256').update('tenant_dev Engineering').digest('hex').slice(0, 24)
    expect(groupFgaId('tenant_dev', 'Engineering')).not.toBe(spaced)
  })

  it('does not collide when a space moves between tenant and name', () => {
    // A space can appear in a group name, but a NUL cannot.
    expect(groupFgaId('a b', 'c')).not.toBe(groupFgaId('a', 'b c'))
  })

  it('server re-exports the shared function', () => {
    expect(fromServer).toBe(groupFgaId)
    expect(groupGrantee('tenant_dev', 'Engineering')).toBe(`group:${groupFgaId('tenant_dev', 'Engineering')}#member`)
  })
})
