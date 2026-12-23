// A wrong orphan rule would delete live permissions, so the rules are tested as a pure function.
import { describe, it, expect } from 'vitest'
import { groupFgaId } from '@wikistead/authz'
import { judge, verdict, scanStore, GRACE_MS, RECONCILED_TYPES, type LiveSet, type ScannedTuple } from '../scripts/orphan-tuple-count.js'
import type { OpenFgaClient } from '@openfga/sdk'

const TENANT = 'tenant_a'
const OTHER = 'tenant_b'

function liveSet(over: Partial<{ pages: string[]; spaces: string[]; templates: string[]; groups: [string, string][]; tenants: string[]; members: Record<string, string[]> }> = {}): LiveSet {
  const objects = new Map<string, Set<string>>()
  for (const t of RECONCILED_TYPES) objects.set(t, new Set())
  for (const id of over.pages ?? []) objects.get('page')!.add(id)
  for (const id of over.spaces ?? []) objects.get('space')!.add(id)
  for (const id of over.templates ?? []) objects.get('template')!.add(id)
  for (const id of over.tenants ?? [TENANT]) objects.get('tenant')!.add(id)
  const groupHashToTenant = new Map<string, string>()
  for (const [tenant, name] of over.groups ?? []) {
    const hash = groupFgaId(tenant, name)
    groupHashToTenant.set(hash, tenant)
    objects.get('group')!.add(hash)
  }
  const membersByTenant = new Map<string, Set<string>>()
  for (const [tenant, subs] of Object.entries(over.members ?? { [TENANT]: [] })) membersByTenant.set(tenant, new Set(subs))
  const total = objects.get('tenant')!.size
  return { objects, groupHashToTenant, membersByTenant, derived: total, total }
}

const aged = (o: Partial<ScannedTuple> = {}): ScannedTuple => ({
  user: 'user:someone', relation: 'view_direct', object: 'page:gone',
  writtenAt: new Date(Date.now() - GRACE_MS - 60_000), ...o,
})

describe('a tuple is an orphan when its object is gone', () => {
  it('finds a tuple whose page row was deleted', () => {
    const r = judge([aged()], liveSet({ pages: [] }))
    expect(r.orphans.page).toBe(1)
    expect(r.orphanTuples.map((t) => t.object)).toEqual(['page:gone'])
  })

  it('leaves a tuple alone while its page lives: whatever the relation', () => {
    // Some grants (space roles, share links, draft creators) have no row, so relations are not checked.
    const live = liveSet({ pages: ['alive'] })
    for (const relation of ['view_direct', 'published', 'is_public', 'manage_direct', 'restricted']) {
      const r = judge([aged({ object: 'page:alive', relation })], live)
      expect(r.orphans.page, `${relation} was flagged by its name`).toBeUndefined()
    }
  })

  it('reports a young orphan as in-grace, and the same tuple as an orphan once aged', () => {
    // Tuples from a transaction that rolled back.
    const live = liveSet({ pages: [] })
    const young = judge([aged({ writtenAt: new Date(Date.now() - 60_000) })], live)
    expect(young.inGrace.page).toBe(1)
    expect(young.orphans.page).toBeUndefined()
    expect(judge([aged()], live).orphans.page).toBe(1)
  })

  it('counts a type the database cannot check', () => {
    // `user` and `share_link` have no relations in the model, so use a made-up type.
    const r = judge([aged({ object: 'widget:1' })], liveSet())
    expect(r.unreconciledTypes.widget).toBe(1)
    expect(r.orphans.widget).toBeUndefined()
  })
})

describe('the per-tuple exception covers two triples', () => {
  it('finds a group membership left behind by a removed member', () => {
    // Other members carry the group, so only this tuple is stale.
    const live = liveSet({ groups: [[TENANT, 'engineering']], members: { [TENANT]: ['still-here'] } })
    const hash = groupFgaId(TENANT, 'engineering')
    const r = judge([aged({ object: `group:${hash}`, relation: 'member', user: 'user:removed' })], live)
    expect(r.orphans.group).toBe(1)
  })

  it('spares a live membership in the tenant the hash belongs to', () => {
    const live = liveSet({ groups: [[TENANT, 'engineering']], members: { [TENANT]: ['still-here'] } })
    const hash = groupFgaId(TENANT, 'engineering')
    const r = judge([aged({ object: `group:${hash}`, relation: 'member', user: 'user:still-here' })], live)
    expect(r.orphans.group).toBeUndefined()
  })

  it('checks a two-tenant sub in the tenant the hash names, not in "some tenant"', () => {
    // The sub is a member of TENANT and was removed from OTHER. The tuple under test is the live one.
    const live = liveSet({
      groups: [[TENANT, 'eng'], [OTHER, 'eng']],
      tenants: [TENANT, OTHER],
      members: { [TENANT]: ['dual'], [OTHER]: [] },
    })
    const liveHash = groupFgaId(TENANT, 'eng')
    const residueHash = groupFgaId(OTHER, 'eng')
    expect(judge([aged({ object: `group:${liveHash}`, relation: 'member', user: 'user:dual' })], live).orphans.group).toBeUndefined()
    expect(judge([aged({ object: `group:${residueHash}`, relation: 'member', user: 'user:dual' })], live).orphans.group).toBe(1)
  })

  it('does not touch a group grant that names no user', () => {
    // The shape roles.ts writes for group-granted roles.
    const live = liveSet({ members: { [TENANT]: [] } })
    const r = judge([aged({ object: `tenant:${TENANT}`, relation: 'admin', user: `group:${groupFgaId(TENANT, 'admins')}#member` })], live)
    expect(r.orphans.tenant).toBeUndefined()
  })

  it('does not touch a tenant default', () => {
    // `space_creator` is not covered by the exception.
    const live = liveSet({ members: { [TENANT]: [] } })
    const r = judge([aged({ object: `tenant:${TENANT}`, relation: 'space_creator', user: `tenant:${TENANT}#member` })], live)
    expect(r.orphans.tenant).toBeUndefined()
  })

  it('holds the exception to exactly the two triples', () => {
    const live = liveSet({ members: { [TENANT]: [] } })
    for (const relation of ['space_creator', 'issue_api_keys', 'viewer', 'manage_direct']) {
      const r = judge([aged({ object: `tenant:${TENANT}`, relation, user: 'user:gone' })], live)
      expect(r.orphans.tenant, `${relation} reached the per-tuple exception`).toBeUndefined()
    }
    for (const relation of ['member', 'admin']) {
      const r = judge([aged({ object: `tenant:${TENANT}`, relation, user: 'user:gone' })], live)
      expect(r.orphans.tenant, `${relation} is one of the two and did not reach it`).toBe(1)
    }
  })
})

describe('an empty derivation is a failed read', () => {
  it('every tuple looks orphaned against an empty live set', () => {
    // Without app.tenant_id, forced RLS returns no rows, so the command refuses to run.
    const empty = liveSet({ pages: [], tenants: [] })
    const r = judge([aged(), aged({ object: 'space:s1' })], empty)
    expect(r.orphans.page).toBe(1)
    expect(r.orphans.space).toBe(1)
    expect(r.tenantsTotal).toBe(0)
  })
})

// An empty scan would otherwise report no orphans and exit 0.
describe('an empty scan is a failed read', () => {
  const live = (): LiveSet => ({
    objects: new Map(RECONCILED_TYPES.map((t) => [t, new Set<string>()])),
    groupHashToTenant: new Map(), membersByTenant: new Map(), derived: 1, total: 1,
  })

  it('a full derivation with zero tuples read is refused, naming both possible causes', () => {
    const v = verdict(judge([], live()))
    expect(v.ok).toBe(false)
    if (!v.ok) {
      expect(v.reason).toMatch(/zero tuples/)
      expect(v.reason, 'a broken read').toMatch(/broken/)
      expect(v.reason, 'or a deployment with nothing written yet').toMatch(/never written/)
    }
  })

  it('the shape that reaches the CLI when scanStore itself answers empty is refused too', async () => {
    // A wrong store id or an expired token returns an empty first page.
    const emptyStore = { read: async () => ({ tuples: [], continuation_token: '' }) } as unknown as OpenFgaClient
    const tuples = await scanStore(emptyStore)
    expect(tuples).toEqual([])
    expect(verdict(judge(tuples, live())).ok).toBe(false)
  })

  it('the other two refusals keep their messages', () => {
    const one: ScannedTuple = { user: 'user:a', relation: 'member', object: 'tenant:t1' }
    expect(verdict(judge([one], { ...live(), derived: 0, total: 1 }))).toMatchObject({ ok: false, reason: expect.stringMatching(/derived 0 of 1/) })
    expect(verdict(judge([one], { ...live(), derived: 0, total: 0 }))).toMatchObject({ ok: false, reason: expect.stringMatching(/zero tenants/) })
  })

  it('a real scan against a full derivation is the one shape that passes', () => {
    const one: ScannedTuple = { user: 'user:a', relation: 'member', object: 'tenant:t1' }
    expect(verdict(judge([one], live()))).toEqual({ ok: true })
  })
})
