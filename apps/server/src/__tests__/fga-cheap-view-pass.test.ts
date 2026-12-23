// `filterAuthorized` settles `view` on pages with a cheap allow-only pass (view_base, excluding restricted
// and trashed pages) before asking `view`. Covers equivalence with `check`, group-held restrictions,
// fall-through on missing answers, hook scope and the cost bounds.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { fgaClient, check, filterAuthorized, writeTuples, deleteTuples } from '@wikistead/authz'
import { registerAuthzHooks } from '@wikistead/hooks'

const now = () => new Date().toISOString()
const page = (id: string) => ({ type: 'page' as const, id })
const STAMP = `cheap-${Date.now().toString(36)}`

// ── Real FGA ──────────────────────────────────────────────────────────────────────────────────

describe('cheap view pass against real FGA (equivalence, group-held deny)', () => {
  const alice = `user:alice-${STAMP}`
  const eve = `user:eve-${STAMP}` // reaches its grant only via group membership
  const group = `group:g-${STAMP}`
  const carol = `user:carol-${STAMP}` // capability-only (settings_direct, no view_base)
  const mallory = `user:mallory-${STAMP}` // no grant at all
  const grace = `user:grace-${STAMP}` // capability-only via comment_direct, a different leaf of `viewable`
  const guestLink = `share_link:cheap-guest-${STAMP}`
  const spacePriv = `space:cheap-priv-${STAMP}`
  const unpublishedParentId = `unpublished-parent-${STAMP}`
  const publicParentId = `public-parent-${STAMP}`

  const P = {
    plain: `plain-${STAMP}`,
    restricted: `restricted-${STAMP}`,
    restrictedViaGroup: `restricted-group-${STAMP}`,
    trashed: `trashed-${STAMP}`,
    capabilityOnly: `capability-only-${STAMP}`,
    commentOnly: `comment-only-${STAMP}`,
    noGrant: `no-grant-${STAMP}`,
    private: `private-${STAMP}`,
    unpublished: `unpublished-${STAMP}`,
    frozen: `frozen-${STAMP}`,
    publicParentChild: `public-parent-child-${STAMP}`,
    shareLinkVisible: `share-link-visible-${STAMP}`,
  }

  const TUPLES = [
    { user: alice, relation: 'view_direct', object: `page:${P.plain}` },
    { user: alice, relation: 'view_direct', object: `page:${P.restricted}` },
    { user: alice, relation: 'restricted', object: `page:${P.restricted}` },
    { user: eve, relation: 'member', object: group },
    { user: `${group}#member`, relation: 'view_direct', object: `page:${P.restrictedViaGroup}` },
    { user: `${group}#member`, relation: 'restricted', object: `page:${P.restrictedViaGroup}` },
    { user: alice, relation: 'view_direct', object: `page:${P.trashed}` },
    { user: 'user:*', relation: 'trashed', object: `page:${P.trashed}` },
    { user: 'share_link:*', relation: 'trashed', object: `page:${P.trashed}` },
    { user: carol, relation: 'settings_direct', object: `page:${P.capabilityOnly}` },
    // comment_direct reaches `viewable` through the comment chain, unlike settings_direct.
    { user: grace, relation: 'comment_direct', object: `page:${P.commentOnly}` },
    // private: cuts the space#viewer inheritance, and there is no direct grant.
    { user: alice, relation: 'viewer', object: spacePriv },
    { user: spacePriv, relation: 'space', object: `page:${P.private}` },
    { user: 'user:*', relation: 'private', object: `page:${P.private}` },
    // unpublished: the parent grant does not cascade until the child itself is published.
    { user: alice, relation: 'view_direct', object: `page:${unpublishedParentId}` },
    { user: `page:${unpublishedParentId}`, relation: 'parent', object: `page:${P.unpublished}` },
    // frozen only restricts editing, so the page stays visible.
    { user: alice, relation: 'view_direct', object: `page:${P.frozen}` },
    { user: 'user:*', relation: 'frozen', object: `page:${P.frozen}` },
    // A public page is `view_base@user:*`. It has no `view_direct`, so it does not cascade to children.
    { user: 'user:*', relation: 'view_base', object: `page:${publicParentId}` },
    { user: `page:${publicParentId}`, relation: 'parent', object: `page:${P.publicParentChild}` },
    // A visible row for the guest, so equivalence covers a true result too.
    { user: guestLink, relation: 'view_direct', object: `page:${P.shareLinkVisible}` },
  ]
  const clean = async () => { for (const t of TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {}) }
  beforeEach(clean)
  afterEach(clean)

  it('filterAuthorized(view) agrees with check(view) for every reader and page', async () => {
    await writeTuples(fgaClient, TUPLES)
    const ids = Object.values(P)
    for (const reader of [alice, eve, carol, grace, guestLink, mallory]) {
      const allowed = await filterAuthorized(fgaClient, reader, 'view', ids)
      for (const id of ids) {
        // `check()` never runs the cheap pass, so it is the reference answer.
        const viaCheck = await check(fgaClient, reader, 'view', page(id))
        expect(allowed.has(id), `${reader} × ${id}`).toBe(viaCheck)
      }
    }
    // Some rows must be visible, or equivalence could hold with everything denied.
    expect((await filterAuthorized(fgaClient, alice, 'view', [P.frozen])).has(P.frozen)).toBe(true)
    expect((await filterAuthorized(fgaClient, guestLink, 'view', [P.shareLinkVisible])).has(P.shareLinkVisible)).toBe(true)
    // These must stay denied, to catch a cheap pass that settles too much.
    expect((await filterAuthorized(fgaClient, alice, 'view', [P.private])).has(P.private)).toBe(false)
    expect((await filterAuthorized(fgaClient, alice, 'view', [P.unpublished])).has(P.unpublished)).toBe(false)
    expect((await filterAuthorized(fgaClient, alice, 'view', [P.publicParentChild])).has(P.publicParentChild)).toBe(false)
  })

  it('a member with a direct grant sees a plain page', async () => {
    await writeTuples(fgaClient, TUPLES)
    const allowed = await filterAuthorized(fgaClient, alice, 'view', [P.plain])
    expect(allowed.has(P.plain)).toBe(true)
  })

  it('directly-restricted page stays absent under the cheap pass', async () => {
    await writeTuples(fgaClient, TUPLES)
    const allowed = await filterAuthorized(fgaClient, alice, 'view', [P.restricted])
    expect(allowed.has(P.restricted)).toBe(false)
  })

  it('a restriction held by the user\'s group still hides the page', async () => {
    await writeTuples(fgaClient, TUPLES)
    // eve reaches view_base via group:g#member, and the same group holds `restricted`. FGA must
    // resolve that userset.
    const allowed = await filterAuthorized(fgaClient, eve, 'view', [P.restrictedViaGroup])
    expect(allowed.has(P.restrictedViaGroup)).toBe(false)
    expect(await check(fgaClient, eve, 'view', page(P.restrictedViaGroup))).toBe(false)
  })

  it('trashed page stays absent under the cheap pass', async () => {
    await writeTuples(fgaClient, TUPLES)
    const allowed = await filterAuthorized(fgaClient, alice, 'view', [P.trashed])
    expect(allowed.has(P.trashed)).toBe(false)
  })

  it('a capability-only holder is included through the `view` fallback', async () => {
    await writeTuples(fgaClient, TUPLES)
    // carol has no view_base, but `viewable` includes `settings`.
    expect(await check(fgaClient, carol, 'view', page(P.capabilityOnly))).toBe(true)
    const allowed = await filterAuthorized(fgaClient, carol, 'view', [P.capabilityOnly])
    expect(allowed.has(P.capabilityOnly)).toBe(true)
  })

  it('a user with no grant sees nothing', async () => {
    await writeTuples(fgaClient, TUPLES)
    const allowed = await filterAuthorized(fgaClient, mallory, 'view', Object.values(P))
    expect(allowed.size).toBe(0)
  })
})

describe('cheap view pass against real FGA with a conditional share_link', () => {
  const validLink = `share_link:cheap-valid-${STAMP}`
  const expiredLink = `share_link:cheap-expired-${STAMP}`
  const PG = `share-link-${STAMP}`
  const futureExpiry = () => new Date(Date.now() + 3600_000).toISOString()
  const pastExpiry = () => new Date(Date.now() - 3600_000).toISOString()

  const TUPLES = [
    { user: validLink, relation: 'view_direct', object: `page:${PG}`,
      condition: { name: 'non_expired', context: { expires_at: futureExpiry() } } },
    { user: expiredLink, relation: 'view_direct', object: `page:${PG}`,
      condition: { name: 'non_expired', context: { expires_at: pastExpiry() } } },
  ]
  const clean = async () => { for (const t of TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {}) }
  beforeEach(async () => { await clean(); await writeTuples(fgaClient, TUPLES) })
  afterEach(clean)

  it('a valid time-bounded share_link is visible with the request context', async () => {
    const ctx = { current_time: now() }
    const allowed = await filterAuthorized(fgaClient, validLink, 'view', [PG], ctx)
    expect(allowed.has(PG)).toBe(true)
    expect(await check(fgaClient, validLink, 'view', page(PG), ctx)).toBe(true)
  })

  it('an expired share_link stays denied', async () => {
    const ctx = { current_time: now() }
    const allowed = await filterAuthorized(fgaClient, expiredLink, 'view', [PG], ctx)
    expect(allowed.has(PG)).toBe(false)
    expect(await check(fgaClient, expiredLink, 'view', page(PG), ctx)).toBe(false)
  })
})

// ── Fake FGA: hook scope and missing answers ──────────────────────────────

function fakeBatchClient(
  // `undefined` means no entry at all, which is different from an explicit `false`.
  answer: (relation: string, object: string) => boolean | undefined,
) {
  const client = {
    batchCheck: async (body: { checks: { relation: string; object: string; correlationId?: string }[] }) => ({
      result: body.checks.flatMap((c) => {
        const v = answer(c.relation, c.object)
        if (v === undefined) return []
        return [{ allowed: v, request: c, correlationId: c.correlationId ?? '' }]
      }),
    }),
  } as unknown as OpenFgaClient
  return client
}

describe('cheap view pass hook scope and absence semantics', () => {
  afterEach(() => registerAuthzHooks({ beforeCheck: undefined, afterCheck: undefined }))

  it('missing entries in the cheap pass fall through to the `view` pass', async () => {
    // `restricted` answers for no id, so nothing can settle cheaply.
    const client = fakeBatchClient((relation, object) => {
      if (relation === 'restricted') return undefined // must not read as `false`
      if (relation === 'view_base') return true
      if (relation === 'trashed') return false
      if (relation === 'view') return object.endsWith(':a') // only 'a' is really visible
      return undefined
    })
    const allowed = await filterAuthorized(client, 'user:u', 'view', ['a', 'b'])
    expect([...allowed]).toEqual(['a'])
  })

  it('an errored cheap-pass entry also falls through to `view`', async () => {
    // The fallback `view` denies, so a wrongly settled 'a' would differ from a fallen-through one.
    const queriedRelations: string[] = []
    const client = {
      batchCheck: async (body: { checks: { relation: string; object: string; correlationId?: string }[] }) => ({
        result: body.checks.map((c) => {
          queriedRelations.push(c.relation)
          if (c.relation === 'restricted') return { error: { code: 'deadline_exceeded' }, request: c, correlationId: c.correlationId ?? '' }
          if (c.relation === 'view_base') return { allowed: true, request: c, correlationId: c.correlationId ?? '' }
          if (c.relation === 'trashed') return { allowed: false, request: c, correlationId: c.correlationId ?? '' }
          return { allowed: false, request: c, correlationId: c.correlationId ?? '' }
        }),
      }),
    } as unknown as OpenFgaClient
    const allowed = await filterAuthorized(client, 'user:u', 'view', ['a'])
    expect(allowed.has('a')).toBe(false)
    expect(queriedRelations, '`view` was asked').toContain('view')
  })

  it('a cheaply settled id still goes through afterCheck as "view" and can be denied', async () => {
    const client = fakeBatchClient((relation) => {
      if (relation === 'view_base') return true
      if (relation === 'restricted') return false
      if (relation === 'trashed') return false
      return true
    })
    const seen: { relation: string; fgaResult: boolean }[] = []
    registerAuthzHooks({
      afterCheck: async (ctx, fgaResult) => {
        seen.push({ relation: ctx.relation, fgaResult })
        return ctx.resource.id === 'deny-me' ? false : undefined // pass-through except one id
      },
    })
    const allowed = await filterAuthorized(client, 'user:u', 'view', ['ok', 'deny-me'])
    expect(allowed.has('ok')).toBe(true)
    expect(allowed.has('deny-me')).toBe(false)
    expect(seen).toHaveLength(2)
    expect(seen.every((s) => s.relation === 'view')).toBe(true)
    // For a cheaply settled id, afterCheck receives a derived `true`.
    expect(seen.find((s) => s.relation === 'view')?.fgaResult).toBe(true)
  })

  it('hooks are never asked about view_base, restricted or trashed', async () => {
    // One id settles cheaply. The other is restricted and must reach the `view` pass.
    const client = fakeBatchClient((relation, object) => {
      if (object.endsWith(':settled')) {
        if (relation === 'view_base') return true
        if (relation === 'restricted') return false
        if (relation === 'trashed') return false
      }
      if (object.endsWith(':fallsthrough')) {
        if (relation === 'view_base') return true
        if (relation === 'restricted') return true
        if (relation === 'trashed') return false
        if (relation === 'view') return false
      }
      return undefined
    })
    const relationsSeen = new Set<string>()
    registerAuthzHooks({
      afterCheck: async (ctx, fgaResult) => {
        relationsSeen.add(ctx.relation)
        return ctx.relation === 'view' ? undefined : false // would flip an unknown relation to false
      },
    })
    const allowed = await filterAuthorized(client, 'user:u', 'view', ['settled', 'fallsthrough'])
    expect([...relationsSeen]).toEqual(['view'])
    expect(allowed.has('settled')).toBe(true)
    expect(allowed.has('fallsthrough')).toBe(false)
  })
})

// ── Cost bounds ───────────────────────────────────────────────────────────────────────────────

function costCountingClient(answer: (relation: string) => boolean) {
  let totalChecks = 0
  const relationCounts = new Map<string, number>()
  const client = {
    batchCheck: async (body: { checks: { relation: string; object: string; correlationId?: string }[] }) => {
      totalChecks += body.checks.length
      for (const c of body.checks) relationCounts.set(c.relation, (relationCounts.get(c.relation) ?? 0) + 1)
      return { result: body.checks.map((c) => ({ allowed: answer(c.relation), request: c, correlationId: c.correlationId ?? '' })) }
    },
  } as unknown as OpenFgaClient
  return { client, totalChecks: () => totalChecks, relationCounts: () => relationCounts }
}

describe('cheap view pass cost bounds', () => {
  const N = 10
  const ids = Array.from({ length: N }, (_, i) => `p${i}`)

  it('a fully visible branch costs exactly 3N checks', async () => {
    const { client, totalChecks, relationCounts } = costCountingClient((relation) => {
      if (relation === 'view_base') return true
      if (relation === 'restricted') return false
      if (relation === 'trashed') return false
      return true
    })
    const allowed = await filterAuthorized(client, 'user:u', 'view', ids)
    expect(allowed.size).toBe(N)
    expect(totalChecks()).toBe(3 * N)
    expect(relationCounts().get('view')).toBeUndefined()
  })

  it('a fully invisible branch costs 3N + N checks', async () => {
    const { client, totalChecks, relationCounts } = costCountingClient((relation) => {
      if (relation === 'view_base') return false
      if (relation === 'restricted') return false
      if (relation === 'trashed') return false
      return false
    })
    const allowed = await filterAuthorized(client, 'user:u', 'view', ids)
    expect(allowed.size).toBe(0)
    expect(totalChecks()).toBe(3 * N + N)
    expect(relationCounts().get('view')).toBe(N)
  })

  it('a non-view capability skips the cheap pass', async () => {
    const { client, totalChecks, relationCounts } = costCountingClient(() => true)
    await filterAuthorized(client, 'user:u', 'edit', ids)
    expect(totalChecks()).toBe(N)
    expect(relationCounts().size).toBe(1)
    expect(relationCounts().has('view_base')).toBe(false)
  })

  it('a space list skips the cheap pass', async () => {
    const { client, totalChecks, relationCounts } = costCountingClient(() => true)
    await filterAuthorized(client, 'user:u', 'view', ids, undefined, 'space')
    expect(totalChecks()).toBe(N)
    expect(relationCounts().has('view_base')).toBe(false)
  })
})
