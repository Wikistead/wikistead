// Capability to FGA relation mapping in packages/authz check.ts, which every authorization check
// goes through. A fake client records the relation sent, and an unmapped capability must throw.
import { describe, it, expect } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, checkMemberAccess } from '@wikistead/authz'
import type { Capability } from '@wikistead/types'

// Records each check() request and returns a fixed result.
function fakeFga(allowed: boolean) {
  const calls: { user: string; relation: string; object: string }[] = []
  const client = {
    check: async (req: { user: string; relation: string; object: string }) => {
      calls.push({ user: req.user, relation: req.relation, object: req.object })
      return { allowed }
    },
  } as unknown as OpenFgaClient
  return { client, calls }
}

describe('capability to FGA relation mapping', () => {
  it('maps page capabilities to the same-named relations', async () => {
    const cases: [Capability, string][] = [['view', 'view'], ['comment', 'comment'], ['edit', 'edit'], ['manage', 'manage']]
    for (const [cap, rel] of cases) {
      const { client, calls } = fakeFga(true)
      await check(client, 'user:u', cap, { type: 'page', id: 'p1' })
      expect(calls.at(-1), `page ${cap}`).toEqual({ user: 'user:u', relation: rel, object: 'page:p1' })
    }
  })

  it('maps space capabilities to viewer, editor and manager', async () => {
    const cases: [Capability, string][] = [['view', 'viewer'], ['edit', 'editor'], ['manage', 'manager']]
    for (const [cap, rel] of cases) {
      const { client, calls } = fakeFga(true)
      await check(client, 'user:u', cap, { type: 'space', id: 's1' })
      expect(calls.at(-1), `space ${cap}`).toEqual({ user: 'user:u', relation: rel, object: 'space:s1' })
    }
  })

  // The table is a Partial<Record<>>, so a new Capability without a row still compiles.
  it('throws for an unmapped capability without calling FGA', async () => {
    const { client, calls } = fakeFga(true)
    const unmapped = 'archive' as Capability
    await expect(check(client, 'user:u', unmapped, { type: 'space', id: 's1' })).rejects.toThrow(/no FGA relation/)
    await expect(check(client, 'user:u', unmapped, { type: 'page', id: 'p1' })).rejects.toThrow(/no FGA relation/)
    expect(calls).toHaveLength(0)
  })

  it('maps the space comment capability to `commenter` (not the page-side `comment`)', async () => {
    const { client, calls } = fakeFga(true)
    await check(client, 'user:u', 'comment', { type: 'space', id: 's1' })
    expect(calls.at(-1)).toEqual({ user: 'user:u', relation: 'commenter', object: 'space:s1' })
  })

  it('returns the FGA result unchanged', async () => {
    const yes = fakeFga(true)
    expect(await check(yes.client, 'user:u', 'view', { type: 'page', id: 'p1' })).toBe(true)
    const no = fakeFga(false)
    expect(await check(no.client, 'user:u', 'view', { type: 'page', id: 'p1' })).toBe(false)
  })
})

describe('checkMemberAccess', () => {
  // Fake batchCheck with per-relation results in the real response shape.
  function fakeBatch(canEdit: boolean, canView: boolean) {
    return {
      batchCheck: async () => ({
        result: [
          { request: { relation: 'edit' }, allowed: canEdit },
          { request: { relation: 'view' }, allowed: canView },
        ],
      }),
    } as unknown as OpenFgaClient
  }
  const page = { type: 'page' as const, id: 'p1' }

  it('leaves edit access writable', async () => {
    expect(await checkMemberAccess(fakeBatch(true, true), 'u', page)).toEqual({ readOnly: false })
  })
  it('makes view-only access read-only', async () => {
    expect(await checkMemberAccess(fakeBatch(false, true), 'u', page)).toEqual({ readOnly: true })
  })
  it('no access returns null', async () => {
    expect(await checkMemberAccess(fakeBatch(false, false), 'u', page)).toBeNull()
  })
})
