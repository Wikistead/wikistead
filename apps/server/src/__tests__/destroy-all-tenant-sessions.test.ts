// All session cookies are host-scoped, so verifying a custom domain ends every session in the tenant.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, afterAll } from 'vitest'
import IORedis from 'ioredis'
import { createSession, destroyAllTenantSessions, destroyMemberSessions } from '../auth/session.js'

const valkey = new IORedis(TEST_VALKEY_URL)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const sub = (name: string) => `destroyall-${name}-${STAMP}`

const sessionCount = async (s: string) => (await valkey.smembers(`member-sess:${T}:${s}`)).length

describe('destroyAllTenantSessions ends sessions of every sign-in method', () => {
  const ALL = ['local', 'federated', 'operator', 'answered', 'none'].map(sub)
  afterAll(async () => {
    for (const s of ALL) await destroyMemberSessions(valkey, T, s).catch(() => {})
    await valkey.quit()
  }, 60_000)

  it.each([
    ['local', 'local password'],
    ['federated', 'IdP session'],
    ['operator', 'break-glass'],
    ['local+factor', 'local with second factor'],
  ] as const)('a `%s` session is revoked (%s)', async (door: 'local' | 'federated' | 'operator' | 'local+factor', _why: string) => {
    const s = sub(door.replace('+', '_'))
    await createSession(valkey, { tenantId: T, sub: s, door })
    expect(await sessionCount(s), 'session created').toBe(1)
    await destroyAllTenantSessions(valkey, T, [s])
    expect(await sessionCount(s), `a ${door} session survived`).toBe(0)
  }, 60_000)

  it('somebody with two sessions loses both', async () => {
    const s = sub('twice')
    await createSession(valkey, { tenantId: T, sub: s, door: 'local' })
    await createSession(valkey, { tenantId: T, sub: s, door: 'local' })
    expect(await sessionCount(s)).toBe(2)
    await destroyAllTenantSessions(valkey, T, [s])
    expect(await sessionCount(s)).toBe(0)
  }, 60_000)

  it('somebody with no session at all is a no-op, not an error', async () => {
    await expect(destroyAllTenantSessions(valkey, T, [sub('nobody-here')])).resolves.toBeUndefined()
  }, 60_000)

  it('sweeps a whole member list in one call, leaving none of them behind', async () => {
    const subs = ['a', 'b', 'c'].map((n) => sub(`list-${n}`))
    for (const s of subs) await createSession(valkey, { tenantId: T, sub: s, door: 'local' })
    for (const s of subs) expect(await sessionCount(s)).toBe(1)
    await destroyAllTenantSessions(valkey, T, subs)
    for (const s of subs) expect(await sessionCount(s), s).toBe(0)
  }, 60_000)
})
