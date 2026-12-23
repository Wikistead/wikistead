import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { fgaClient, checkRelation, writeTuples, deleteTuples } from '@wikistead/authz'
import { groupFgaId, syncMemberGroups } from '../auth/group-sync.js'

const T = 'tenant_dev'
const SUB = 'gsync-user'
const PAGE = 'gsync-page'
const gid = (n: string) => groupFgaId(T, n)
// group is not a page/space ResourceRef, so check membership via the raw FGA client.
const isMember = async (n: string) =>
  (await fgaClient.check({ user: `user:${SUB}`, relation: 'member', object: `group:${gid(n)}` })).allowed === true
const grantTuple = { user: `group:${gid('Engineering')}#member`, relation: 'view_direct', object: `page:${PAGE}` }

// Delete tuples one at a time, before and after: writes and deletes are not idempotent.
const reset = async () => {
  const tuples = [
    { user: `user:${SUB}`, relation: 'member', object: `group:${gid('Engineering')}` },
    { user: `user:${SUB}`, relation: 'member', object: `group:${gid('Sales')}` },
    grantTuple,
  ]
  for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {})
}
beforeAll(reset)
afterAll(reset)

describe('group-sync', () => {
  it('groupFgaId is deterministic, tenant-unique, and FGA-id-safe (hex)', () => {
    expect(groupFgaId(T, 'Engineering')).toBe(groupFgaId(T, 'Engineering')) // same (tenant,name) → same id
    expect(groupFgaId(T, 'Engineering')).not.toBe(groupFgaId('tenant_acme', 'Engineering')) // tenant-unique
    expect(groupFgaId(T, '営業 / Sales チーム')).toMatch(/^[0-9a-f]+$/) // JP/space/symbol name → safe id
  })

  it('diffs add/remove, a group grant resolves view, and dropping the group revokes it', async () => {
    // A page granted to the Engineering group.
    await writeTuples(fgaClient, [grantTuple])

    // Login 1: the member joins Engineering + Sales → both group#member tuples written.
    await syncMemberGroups(fgaClient, T, SUB, [], ['Engineering', 'Sales'])
    expect(await isMember('Engineering')).toBe(true)
    expect(await isMember('Sales')).toBe(true)
    // The group grant gives the member view (and makes them @mentionable on the page).
    expect(await checkRelation(fgaClient, `user:${SUB}`, 'view', { type: 'page', id: PAGE })).toBe(true)

    // Login 2 drops Engineering: only that tuple is deleted and its view is revoked.

    await syncMemberGroups(fgaClient, T, SUB, ['Engineering', 'Sales'], ['Sales'])
    expect(await isMember('Engineering')).toBe(false)
    expect(await isMember('Sales')).toBe(true)
    expect(await checkRelation(fgaClient, `user:${SUB}`, 'view', { type: 'page', id: PAGE })).toBe(false)
  })
})
