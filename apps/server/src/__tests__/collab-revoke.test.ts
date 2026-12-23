import { describe, it, expect } from 'vitest'
import { publishRevoke, revokeChannel } from '../collab-revoke.js'

// The channel and payload used to forward a share-link revoke to the collab server. The disconnect
// itself is tested in apps/collab revoke-scope.test.ts.
describe('revokeChannel', () => {
  it('targets the tenant-wide channel, whatever the link resource is', () => {
    expect(revokeChannel('tenant_dev')).toBe('wks:revoke:t:tenant_dev')
  })
})

describe('publishRevoke', () => {
  it('publishes { shareLinkId } on the tenant channel and returns the subscriber count', async () => {
    const calls: { channel: string; message: string }[] = []
    const valkey = { publish: async (channel: string, message: string) => { calls.push({ channel, message }); return 2 } }
    const n = await publishRevoke(valkey as never, { tenantId: 'tenant_dev', shareLinkId: 'link-1' })
    expect(n).toBe(2)
    expect(calls).toEqual([
      { channel: 'wks:revoke:t:tenant_dev', message: JSON.stringify({ shareLinkId: 'link-1' }) },
    ])
  })

  it('returns 0 on a Valkey error (the revocation itself already succeeded)', async () => {
    const valkey = { publish: async () => { throw new Error('valkey down') } }
    await expect(
      publishRevoke(valkey as never, { tenantId: 't', shareLinkId: 'l' }),
    ).resolves.toBe(0)
  })
})
