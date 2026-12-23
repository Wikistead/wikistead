import { fgaClient, writeTuples, type TupleInput } from '@wikistead/authz'

// The authority on membership is the FGA `tenant#member` tuple. A `members` row alone grants nothing.
export const memberTuples = (tenantId: string, subs: string[]): TupleInput[] =>
  subs.map((sub) => ({ user: `user:${sub}`, relation: 'member', object: `tenant:${tenantId}` }))

// Written one at a time: OpenFGA rejects a whole batch if any tuple exists, which would leave the
// others ungranted.
export async function ensureMembers(tenantId: string, subs: string[]): Promise<void> {
  for (const tuple of memberTuples(tenantId, subs)) {
    await writeTuples(fgaClient, [tuple]).catch(() => { /* already a member */ })
  }
}
