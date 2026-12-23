// The hook registry is module-global, so hooks are reset after every test.
import { describe, it, expect, afterEach } from 'vitest'
import type { OpenFgaClient } from '@openfga/sdk'
import { check, checkRelation, checkMemberAccess, filterAuthorized } from '@wikistead/authz'
import { registerAuthzHooks } from '@wikistead/hooks'

function fakeFga(allowed: boolean) {
  const calls: { user: string; relation: string; object: string }[] = []
  const client = {
    check: async (req: { user: string; relation: string; object: string }) => {
      calls.push({ user: req.user, relation: req.relation, object: req.object })
      return { allowed }
    },
    // SDK >=0.8 batchCheck shape. `view` is always allowed, and other relations follow `allowed`.
    batchCheck: async (body: { checks: { user: string; relation: string; object: string; correlationId?: string }[] }) => ({
      result: body.checks.map((c) => ({ allowed: c.relation === 'view' ? true : allowed, request: c, correlationId: c.correlationId ?? c.relation })),
    }),
  } as unknown as OpenFgaClient
  return { client, calls }
}

// Spy hooks. Returning undefined passes the FGA result through.
function spyHooks(opts: { beforeVerdict?: boolean; afterVerdict?: boolean } = {}) {
  const beforeCalls: { relation: string }[] = []
  const afterCalls: { relation: string; fgaResult: boolean }[] = []
  registerAuthzHooks({
    beforeCheck: async (ctx) => { beforeCalls.push({ relation: ctx.relation }); return opts.beforeVerdict },
    afterCheck: async (ctx, fgaResult) => { afterCalls.push({ relation: ctx.relation, fgaResult }); return opts.afterVerdict },
  })
  return { beforeCalls, afterCalls }
}

afterEach(() => {
  // The registry merges, so overwrite with undefined.
  registerAuthzHooks({ beforeCheck: undefined, afterCheck: undefined })
})

describe('authz hook scope', () => {
  it('for check(), beforeCheck can short-circuit and afterCheck can override', async () => {
    // beforeCheck short-circuit: deny before FGA.
    {
      const { client, calls } = fakeFga(true)
      const { beforeCalls, afterCalls } = spyHooks({ beforeVerdict: false })
      expect(await check(client, 'user:u', 'view', { type: 'page', id: 'p1' })).toBe(false)
      expect(beforeCalls).toHaveLength(1)
      expect(beforeCalls[0]!.relation).toBe('view')
      expect(calls).toHaveLength(0) // FGA not called
      expect(afterCalls).toHaveLength(0)
      registerAuthzHooks({ beforeCheck: undefined, afterCheck: undefined })
    }
    // afterCheck override: FGA allowed, hook denies.
    {
      const { client, calls } = fakeFga(true)
      const { afterCalls } = spyHooks({ afterVerdict: false })
      expect(await check(client, 'user:u', 'edit', { type: 'space', id: 's1' })).toBe(false)
      expect(calls).toHaveLength(1)
      expect(afterCalls).toEqual([{ relation: 'editor', fgaResult: true }])
    }
  })

  it('applies to filterAuthorized, which is built on check()', async () => {
    const { client } = fakeFga(true)
    const { afterCalls } = spyHooks({ afterVerdict: false }) // deny everything post-FGA
    const allowed = await filterAuthorized(client, 'user:u', 'view', ['a', 'b'])
    expect(allowed.size).toBe(0)
    expect(afterCalls).toHaveLength(2)
  })

  it('does not apply to checkRelation (raw reads, public reader, hook self-reads)', async () => {
    const { client, calls } = fakeFga(true)
    const { beforeCalls, afterCalls } = spyHooks({ beforeVerdict: false, afterVerdict: false }) // would deny if consulted
    expect(await checkRelation(client, 'user:anonymous', 'view', { type: 'page', id: 'p1' })).toBe(true)
    expect(calls).toHaveLength(1)
    expect(beforeCalls).toHaveLength(0)
    expect(afterCalls).toHaveLength(0)
  })

  it('does not apply to checkMemberAccess, which relies on model exclusions instead', async () => {
    const { client } = fakeFga(true)
    const { beforeCalls, afterCalls } = spyHooks({ beforeVerdict: false, afterVerdict: false })
    const access = await checkMemberAccess(client, 'u', { type: 'page', id: 'p1' })
    expect(access).toEqual({ readOnly: false })
    expect(beforeCalls).toHaveLength(0)
    expect(afterCalls).toHaveLength(0)
  })

  it('passes the FGA result through when no hooks are registered', async () => {
    const { client } = fakeFga(true)
    expect(await check(client, 'user:u', 'view', { type: 'page', id: 'p1' })).toBe(true)
    const denied = fakeFga(false)
    expect(await check(denied.client, 'user:u', 'view', { type: 'page', id: 'p1' })).toBe(false)
  })
})
