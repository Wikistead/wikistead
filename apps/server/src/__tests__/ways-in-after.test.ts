// Pure tests over a db stub keyed by table name.
import { describe, it, expect, afterEach } from 'vitest'
import { waysInAfter, assertClosingIsSafe, assertNotLastExemptAdmin, anAdminHoldsAKey, SSO_FLOOR_REFUSAL } from '../auth/login-methods.js'
import type { TenantDb } from '../db/index.js'

type Stub = {
  oidcRows?: { id: string; enabled: boolean }[]
  samlEnabled?: boolean
  localSelected?: boolean
  adminWithKey?: number
  ssoRequired?: boolean
}

const dbStub = (o: Stub) =>
  ({
    sql: Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join('?')
        if (q.includes('local_credentials')) return [{ n: o.adminWithKey ?? 0 }]
        if (q.includes('tenant_oidc')) return o.oidcRows ?? []
        if (q.includes('tenant_saml')) return o.samlEnabled === undefined ? [] : [{ enabled: o.samlEnabled }]
        if (q.includes('tenant_login_prefs')) return [{ local_login_enabled: !!o.localSelected, platform_login_disabled: false, sso_required: !!o.ssoRequired }]
        return []
      },
      { unsafe: async () => [] },
    ),
  }) as unknown as TenantDb

const TENANT = { id: 't1', plan: 'business' }
const NO_PLATFORM = 'local,tenant-oidc,saml' // no platform IdP in this deployment

afterEach(() => { delete process.env.PLATFORM_OIDC_ISSUER })

describe('an enabled method is not necessarily usable', () => {
  it('drops password login when no administrator has a password', async () => {
    // `local` is enabled, but nobody can sign in with it.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], localSelected: true, adminWithKey: 0 })
    const after = await waysInAfter(db, TENANT, { id: 'c1', live: true }, NO_PLATFORM)
    expect(after, 'password login without holders counted as usable').toEqual([])
  })

  it('keeps it when an active administrator has a password', async () => {
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], localSelected: true, adminWithKey: 1 })
    const after = await waysInAfter(db, TENANT, { id: 'c1', live: true }, NO_PLATFORM)
    expect(after.map((w) => [w.kind, w.usable])).toEqual([['local', 'yes']])
  })

  it('checks that an administrator, not just any member, has a password', async () => {
    // Members with passwords and no admin with one means people can sign in but nobody can administer.
    const q: string[] = []
    const db = {
      sql: Object.assign(
        async (strings: TemplateStringsArray) => {
          const text = strings.join('?')
          if (text.includes('local_credentials')) { q.push(text); return [{ n: 1 }] }
          if (text.includes('tenant_oidc')) return [{ id: 'c1', enabled: true }]
          if (text.includes('tenant_login_prefs')) return [{ local_login_enabled: true, platform_login_disabled: false, sso_required: false }]
          return []
        },
        { unsafe: async () => [] },
      ),
    } as unknown as TenantDb
    await waysInAfter(db, TENANT, { id: 'c1', live: true }, NO_PLATFORM)
    expect(q.length, 'credential query not issued').toBeGreaterThan(0)
    expect(q[0], 'credential query not restricted to administrators').toMatch(/role\s*=\s*'admin'/)
    expect(q[0], 'deactivated administrators not excluded').toMatch(/deactivated_at IS NULL/)
  })

  it('counts an unverifiable federated method instead of refusing SSO-only tenants', async () => {
    // The server cannot enumerate who an external IdP admits, so it reports such methods as unverified.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }, { id: 'c2', enabled: true }], localSelected: false })
    const after = await waysInAfter(db, TENANT, { id: 'c1', live: true }, NO_PLATFORM)
    expect(after.map((w) => w.usable)).toEqual(['unknown'])
  })

  it('skips the check when the method being closed is already off', async () => {
    // `live: false` means the write removes nothing.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], localSelected: false })
    const after = await waysInAfter(db, TENANT, { id: 'gone', live: false }, NO_PLATFORM)
    expect(after.length, 'no-op write was checked').toBe(1)
  })
})

describe('removing the last admin password', () => {
  // `isLastAdmin` counts administrators without looking at credentials. With password login as the
  // only method and admins A (password) and B (none), demoting A passes that check but leaves nobody
  // able to administer.
  const oneAdminHoldsAKey = (holders: number) =>
    ({
      sql: Object.assign(
        async (strings: TemplateStringsArray, ...vals: unknown[]) => {
          const q = strings.join('?')
          // `holders` counts admins with a password other than the excluded one.
          if (q.includes('local_credentials')) {
            // The unexcluded query (no `m.sub <>`) is the "already broken before this write" check;
            // answer yes so the write reaches the real check.
            if (!q.includes('m.sub <>')) return [{ n: 1 }]
            return [{ n: vals.some((v) => v === 'A') ? holders : holders + 1 }]
          }
          if (q.includes('tenant_oidc')) return []
          if (q.includes('tenant_login_prefs')) return [{ local_login_enabled: true, platform_login_disabled: false, sso_required: false }]
          return []
        },
        { unsafe: async () => [] },
      ),
    }) as unknown as TenantDb

  it('refuses a demotion that leaves no administrator holding a key', async () => {
    await expect(assertClosingIsSafe(oneAdminHoldsAKey(0), TENANT, { demoting: 'A' }, { env: NO_PLATFORM }))
      .rejects.toMatchObject({ statusCode: 409, code: 'login_lockout' })
  })

  it('allows it when another administrator still holds one', async () => {
    await expect(assertClosingIsSafe(oneAdminHoldsAKey(1), TENANT, { demoting: 'A' }, { env: NO_PLATFORM }))
      .resolves.toBe(false)
  })

  it('excludes the member being demoted from the check', async () => {
    // Without the exclusion the demoted admin would count as still holding a password.
    const seen: unknown[][] = []
    const db = {
      sql: Object.assign(
        async (strings: TemplateStringsArray, ...vals: unknown[]) => {
          const q = strings.join('?')
          if (q.includes('local_credentials')) { seen.push(vals); return [{ n: 1 }] }
          if (q.includes('tenant_login_prefs')) return [{ local_login_enabled: true, platform_login_disabled: false, sso_required: false }]
          return []
        },
        { unsafe: async () => [] },
      ),
    } as unknown as TenantDb
    await waysInAfter(db, TENANT, { demoting: 'A' }, NO_PLATFORM)
    expect(seen.length, 'credential query not issued').toBeGreaterThan(0)
    expect(seen[0], 'excluded member not passed to the query').toContain('A')
  })
})

describe('results', () => {
  it('allows a write that leaves a usable method', async () => {
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], localSelected: true, adminWithKey: 1 })
    // `false` means no guard was triggered. SCIM's suspendMember uses it to decide on an audit entry.
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { env: NO_PLATFORM })).resolves.toBe(false)
  })

  it('refuses a write that leaves nothing at all', async () => {
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], localSelected: true, adminWithKey: 0 })
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { env: NO_PLATFORM }))
      .rejects.toMatchObject({ statusCode: 409, code: 'login_lockout' })
  })

  it('asks for confirmation when one unverifiable method is left, and names it', async () => {
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }, { id: 'c2', enabled: true }], localSelected: false })
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { env: NO_PLATFORM }))
      .rejects.toMatchObject({ statusCode: 409, code: 'confirm_required', remainingKind: 'oidc' })
  })

  it('lets the same write through when it repeats itself with confirm', async () => {
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }, { id: 'c2', enabled: true }], localSelected: false })
    // `true`: confirm let a confirm_required case through. SCIM always sends confirm and uses this.
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { confirm: true, env: NO_PLATFORM })).resolves.toBe(true)
  })

  it('does not ask when two or more methods remain', async () => {
    // Only `local` can be verified, so asking whenever nothing is verifiable would turn every cleanup
    // in an SSO-only tenant into a 409.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }, { id: 'c2', enabled: true }, { id: 'c3', enabled: true }], localSelected: false })
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { env: NO_PLATFORM })).resolves.toBe(false)
  })

  it('confirm does not override a refusal', async () => {
    // The flag only matters for confirm_required.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], localSelected: true, adminWithKey: 0 })
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { confirm: true, env: NO_PLATFORM }))
      .rejects.toMatchObject({ code: 'login_lockout' })
  })
})

describe('assertNotLastExemptAdmin', () => {
  // The `exemptOnly` join fragment is invisible to a strings-only stub, so answers are returned in call
  // order: first `{exemptOnly, without: sub}`, then (only if that returned 0) `{exemptOnly}`.
  const stub = (opts: { selected: boolean; exempt: boolean; answers: number[] }) => {
    let i = 0
    return {
      sql: Object.assign(
        async (strings: TemplateStringsArray) => {
          const q = strings.join('?')
          if (q.includes('sso_exemptions')) return opts.exempt ? [{ member_sub: 'A' }] : []
          if (q.includes('local_credentials')) { const n = opts.answers[i] ?? 0; i++; return [{ n }] }
          if (q.includes('tenant_login_prefs')) return [{ sso_required: opts.selected, local_login_enabled: false, platform_login_disabled: false }]
          return []
        },
        { unsafe: async () => [] },
      ),
    } as unknown as TenantDb
  }

  it('steps aside when the stance is not selected at all', async () => {
    const db = stub({ selected: false, exempt: true, answers: [0, 0] })
    // `false`: not applicable. `true` would mean confirm let a warning through.
    await expect(assertNotLastExemptAdmin(db, TENANT, 'A', false)).resolves.toBe(false)
  })

  it("steps aside when the write's target is not exempt", async () => {
    const db = stub({ selected: true, exempt: false, answers: [0, 0] })
    await expect(assertNotLastExemptAdmin(db, TENANT, 'A', false)).resolves.toBe(false)
  })

  it('steps aside when another exempt admin still holds a key', async () => {
    const db = stub({ selected: true, exempt: true, answers: [1] }) // first call (without A) answers 1
    await expect(assertNotLastExemptAdmin(db, TENANT, 'A', false)).resolves.toBe(false)
  })

  it('steps aside when no exempt admin had a password before the write', async () => {
    // Both calls answer 0: A never had a password, so the write removes nothing.
    const db = stub({ selected: true, exempt: true, answers: [0, 0] })
    await expect(assertNotLastExemptAdmin(db, TENANT, 'A', false)).resolves.toBe(false)
  })

  it('warns with confirm_required when the write removes the last exempt admin', async () => {
    // Without A the count is 0 and with A it is 1, so A is the last one.
    const db = stub({ selected: true, exempt: true, answers: [0, 1] })
    await expect(assertNotLastExemptAdmin(db, TENANT, 'A', false))
      .rejects.toMatchObject({ statusCode: 409, code: 'confirm_required' })
  })

  it('lets a retry with confirm through', async () => {
    const db = stub({ selected: true, exempt: true, answers: [0, 1] })
    // `true`: confirm let the warning through.
    await expect(assertNotLastExemptAdmin(db, TENANT, 'A', true)).resolves.toBe(true)
  })
})

describe('an exempt admin with password login enabled counts as usable', () => {
  // sso_required, one federated connection, A is the only exempt admin with a password. Calls the
  // guards in route order (assertNotLastExemptAdmin, then assertClosingIsSafe), so this also covers
  // removing an unrelated admin without a confirm_required prompt.
  const scenario = (excludedIsTheExemptKeyHolder: boolean) => {
    // waysInAfter asks once per remaining connection without `exemptOnly` (answers 0 because `local` is
    // removed under sso_required), then once for the synthetic exempt entry, which answers 1 if A still has
    // a password after the write and 0 if the write targets A.
    let i = 0
    const answers = excludedIsTheExemptKeyHolder ? [0] : [1]
    return {
      sql: Object.assign(
        async (strings: TemplateStringsArray) => {
          const q = strings.join('?')
          if (q.includes('sso_exemptions')) return excludedIsTheExemptKeyHolder ? [{ member_sub: 'A' }] : []
          if (q.includes('local_credentials')) {
            // assertClosingIsSafe's own "does the excluded member have a password" query (no
            // `m.sub <>`). B has a regular password, so answer yes and let the write reach waysInAfter.
            if (!q.includes('m.sub <>')) return [{ n: 1 }]
            const n = answers[i] ?? 0; i++; return [{ n }]
          }
          if (q.includes('tenant_oidc')) return [{ id: 'c1', enabled: true }]
          if (q.includes('tenant_saml')) return []
          if (q.includes('tenant_login_prefs')) return [{ sso_required: true, local_login_enabled: true, platform_login_disabled: false }]
          return []
        },
        { unsafe: async () => [] },
      ),
    } as unknown as TenantDb
  }

  it("waysInAfter adds a synthetic 'yes' entry for the exempt admin's password", async () => {
    const db = scenario(false) // the target is not the exempt admin
    const after = await waysInAfter(db, TENANT, { deactivating: 'B' }, NO_PLATFORM)
    expect(after.map((w) => [w.kind, w.usable])).toContainEqual(['local', 'yes'])
  })

  it('allows removing admin B, who is not the exempt admin', async () => {
    // Without the synthetic entry no method could be 'yes' under sso_required, so every such write
    // would get confirm_required.
    const db = scenario(false)
    await expect(assertNotLastExemptAdmin(db, TENANT, 'B', false)).resolves.toBe(false)
    await expect(assertClosingIsSafe(db, TENANT, { deactivating: 'B' }, { env: NO_PLATFORM })).resolves.toBe(false)
  })

  // Removing A itself is covered by the assertNotLastExemptAdmin tests above, whose stub matches that
  // function's two-call sequence.
})

describe('no synthetic entry when password login is off', () => {
  // The synthetic entry requires the deployment to allow `local` and the tenant to enable it. Each
  // case below removes one of those.
  it('local_login_enabled = false gives no entry even if an exempt admin has a password', async () => {
    // adminWithKey: 1 would answer yes, but localLoginEnabled must short-circuit first.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], ssoRequired: true, localSelected: false, adminWithKey: 1 })
    const after = await waysInAfter(db, TENANT, { deactivating: 'B' }, NO_PLATFORM)
    expect(after.some((w) => w.kind === 'local'), "a 'local' entry appeared despite local_login_enabled being false").toBe(false)
  })

  it('LOGIN_METHODS without local gives no entry even though the tenant enabled it', async () => {
    // The deployment setting does not rewrite the tenant's own preference row.
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }], ssoRequired: true, localSelected: true, adminWithKey: 1 })
    const after = await waysInAfter(db, TENANT, { deactivating: 'B' }, 'tenant-oidc,saml')
    expect(after.some((w) => w.kind === 'local'), 'a local entry appeared despite LOGIN_METHODS excluding local').toBe(false)
  })
})

describe("distinguishing the two confirm_required responses", () => {
  it("assertNotLastExemptAdmin's refusal carries floor: 'sso_exempt'", async () => {
    // Call-order stub (see above): the first credential query (without A) answers 0, the second
    // (including A) answers 1.
    let i = 0
    const answers = [0, 1]
    const stub = {
      sql: Object.assign(
        async (strings: TemplateStringsArray) => {
          const q = strings.join('?')
          if (q.includes('sso_exemptions')) return [{ member_sub: 'A' }]
          if (q.includes('local_credentials')) { const n = answers[i] ?? 0; i++; return [{ n }] }
          if (q.includes('tenant_login_prefs')) return [{ sso_required: true, local_login_enabled: false, platform_login_disabled: false }]
          return []
        },
        { unsafe: async () => [] },
      ),
    } as unknown as TenantDb
    await expect(assertNotLastExemptAdmin(stub, TENANT, 'A', false)).rejects.toMatchObject({ floor: 'sso_exempt', code: 'confirm_required' })
  })

  it("assertClosingIsSafe's confirm_required has no floor property", async () => {
    const db = dbStub({ oidcRows: [{ id: 'c1', enabled: true }, { id: 'c2', enabled: true }], localSelected: false })
    await expect(assertClosingIsSafe(db, TENANT, { id: 'c1', live: true }, { env: NO_PLATFORM }))
      .rejects.not.toHaveProperty('floor')
  })

  it('the exempt-admin refusal text describes the operator recovery', () => {
    expect(SSO_FLOOR_REFUSAL.lastExemptAdmin).toMatch(/an operator can create a new administrator at a fresh address and give each stranded member a password entrance/)
  })
})
