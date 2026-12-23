// Only people with a product session the sweep will end are counted.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import IORedis from 'ioredis'
import { createSession, countSweptSessions, destroyMemberSessions, destroyUnsatisfiedSessions } from '../auth/session.js'

const valkey = new IORedis(TEST_VALKEY_URL)
const T = 'tenant_dev'
const STAMP = Date.now().toString(36)
const sub = (name: string) => `signoutcnt-${name}-${STAMP}`
const ALL = ['none', 'local', 'twice', 'idp', 'answered'].map(sub)

afterAll(async () => {
  for (const s of ALL) await destroyMemberSessions(valkey, T, s).catch(() => {})
  await valkey.quit()
}, 60_000)

beforeAll(async () => {
  for (const s of ALL) await destroyMemberSessions(valkey, T, s).catch(() => {})
}, 60_000)

describe('sign-out count', () => {
  it('does not count someone who is not signed in', async () => {
    // The unsatisfied set includes members with no session.
    expect(await countSweptSessions(valkey, T, [sub('none')]), 'counted somebody with no session at all')
      .toBe(0)
  }, 60_000)

  it('counts a person with product sessions once', async () => {
    // Someone signed in on two devices is one person.
    await createSession(valkey, { tenantId: T, sub: sub('local'), door: 'local' })
    expect(await countSweptSessions(valkey, T, [sub('local')])).toBe(1)

    await createSession(valkey, { tenantId: T, sub: sub('twice'), door: 'local' })
    await createSession(valkey, { tenantId: T, sub: sub('twice'), door: 'local' })
    expect(await countSweptSessions(valkey, T, [sub('twice')]), 'two sessions were counted as two people')
      .toBe(1)
  }, 60_000)

  it('does not count a federated session', async () => {
    // The second factor is only required on the product's own sign-in, so federated sessions are kept.
    await createSession(valkey, { tenantId: T, sub: sub('idp'), door: 'federated' })
    expect(await countSweptSessions(valkey, T, [sub('idp')]), 'a federated session was counted as swept')
      .toBe(0)
  }, 60_000)

  it('counts a local+factor session, since the accepted kinds may have changed', async () => {
    // `local+factor` satisfied the old requirement and may fail the new one.
    await createSession(valkey, { tenantId: T, sub: sub('answered'), door: 'local+factor' })
    expect(await countSweptSessions(valkey, T, [sub('answered')]),
      'somebody who answered the old stance was left out of the count').toBe(1)
  }, 60_000)

  it('counts people with sessions, not every unsatisfied member', async () => {
    // Four members, two signed in through the product: the answer is two.
    expect(await countSweptSessions(valkey, T, ALL), 'the count was the size of the set, not the people in it')
      .toBe(3)
  }, 60_000)
})

// The sweep must end the same set of sessions the count reports.
describe('session sweep', () => {
  const s2 = (name: string) => `signoutsw-${name}-${STAMP}`
  const MINE = ['answered', 'plain', 'federated', 'operator'].map(s2)

  afterAll(async () => { for (const s of MINE) await destroyMemberSessions(valkey, T, s).catch(() => {}) }, 60_000)

  it('ends a `local+factor` session whose factor kind is no longer accepted', async () => {
    // An authenticator-app session under `any` is `local+factor`, so narrowing to `passkey` must end it.
    await createSession(valkey, { tenantId: T, sub: s2('answered'), door: 'local+factor' })
    expect(await destroyUnsatisfiedSessions(valkey, T, [s2('answered')]),
      'somebody who answered the old stance kept their session').toBe(1)
    expect(await countSweptSessions(valkey, T, [s2('answered')]), 'and it is gone').toBe(0)
  }, 60_000)

  it('ends a plain `local` session', async () => {
    await createSession(valkey, { tenantId: T, sub: s2('plain'), door: 'local' })
    expect(await destroyUnsatisfiedSessions(valkey, T, [s2('plain')])).toBe(1)
  }, 60_000)

  it.each([
    ['federated', 'an identity provider said who this is; that keeps it out of this policy'],
    ['operator', 'the break-glass path crosses requirements on purpose; it is the way back in'],
  ] as const)('a `%s` session stays, whatever the stance says', async (door, why) => {
    // Federated and operator sessions are kept because the filter is an allowlist.
    await createSession(valkey, { tenantId: T, sub: s2(door), door })
    expect(await destroyUnsatisfiedSessions(valkey, T, [s2(door)]), `${door}: ${why}`).toBe(0)
    expect(await countSweptSessions(valkey, T, [s2(door)]), `${door} was counted as swept`).toBe(0)
  }, 60_000)
})
