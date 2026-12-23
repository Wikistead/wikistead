// Workspace addresses come from a declared template. With none, single-host installs must not be
// given a made-up `https://<slug>.<host>` address. Covers the template validator and the refusal in
// local-admin, which must happen before any write.
import { describe, it, expect } from 'vitest'
import { readTenantUrlTemplate, TENANT_URL_TEMPLATE_ENV } from '../auth/tenant-url-template.js'
import { createLocalAdmin } from '../scripts/local-admin.js'
import type postgres from 'postgres'

describe('address template', () => {
  it('renders the two templates the documentation offers', () => {
    const shipped = readTenantUrlTemplate('https://{slug}.wikistead.com')
    expect(shipped.ok && shipped.render('acme')).toBe('https://acme.wikistead.com')
    const dev = readTenantUrlTemplate('http://{slug}.localhost:5173')
    expect(dev.ok && dev.render('acme'), 'the port and the scheme survive').toBe('http://acme.localhost:5173')
  })

  it('drops a trailing slash, because every caller appends a path', () => {
    const t = readTenantUrlTemplate('https://{slug}.example.com/')
    expect(t.ok && `${t.render('acme')}/invite?token=x`).toBe('https://acme.example.com/invite?token=x')
  })

  // Shapes an operator might write that resolve to the wrong workspace or none:
  // `resolveTenantFromHost` reads only `hostname.split('.')[0]`.
  it.each([
    ['https://ws-{slug}.example.com', 'placeholder-not-the-first-label', 'the first label is `ws-<slug>`, so every workspace 404s'],
    ['https://app.{slug}.com', 'placeholder-not-the-first-label', 'the first label is `app`, so nothing ever resolves'],
    ['https://example.com/{slug}', 'placeholder-outside-host', 'resolution is by host: everybody lands in one workspace'],
    ['https://{slug}.com', 'parent-zone-is-a-public-suffix', 'a workspace named `google` would address somebody else’s domain'],
  ])('refuses %s', (template, fault, why) => {
    const verdict = readTenantUrlTemplate(template)
    expect(verdict.ok, why).toBe(false)
    expect(!verdict.ok && verdict.fault).toBe(fault)
  })

  it.each([
    [undefined, 'unset'],
    ['   ', 'unset'],
    ['wiki.example.com', 'no-placeholder'],                      // the old host-only value
    ['https://example.com', 'no-placeholder'],                  // one fixed host cannot address two workspaces
    ['{slug}.example.com', 'unparseable'],                      // no scheme
    ['https://{slug}.{slug}.example.com', 'repeated-placeholder'],
    ['ftp://{slug}.example.com', 'scheme'],
    ['https://u:p@{slug}.example.com', 'not-an-origin'],
    ['https://{slug}.example.com/wiki', 'not-an-origin'],
    ['https://{slug}.example.com?a=1', 'not-an-origin'],
  ])('refuses %s', (template, fault) => {
    const verdict = readTenantUrlTemplate(template as string | undefined)
    expect(verdict.ok).toBe(false)
    expect(!verdict.ok && verdict.fault).toBe(fault)
  })

  it('names the variable in every refusal', () => {
    for (const t of [undefined, 'wiki.example.com', 'https://{slug}.com', 'https://example.com/{slug}']) {
      const v = readTenantUrlTemplate(t)
      expect(!v.ok && v.why).toContain(TENANT_URL_TEMPLATE_ENV)
    }
  })
})

describe('local-admin refuses before it writes anything', () => {
  // `createLocalAdmin` writes the tenant row, login prefs, an invite and ledger rows, so the address
  // must be resolved before any of that. The stub returns nothing for reads and throws on writes.
  const readsOnly = ((strings: TemplateStringsArray) => {
    const text = strings.join(' ? ')
    if (/\b(insert|update|delete)\b/i.test(text)) {
      throw new Error(`a write ran before the refusal: ${text.trim().slice(0, 60)}`)
    }
    return Promise.resolve([])
  }) as unknown as postgres.Sql

  const withoutTemplate = async <T>(body: () => Promise<T>): Promise<T> => {
    const saved = process.env[TENANT_URL_TEMPLATE_ENV]
    delete process.env[TENANT_URL_TEMPLATE_ENV]
    try { return await body() } finally { if (saved !== undefined) process.env[TENANT_URL_TEMPLATE_ENV] = saved }
  }

  it('refuses with no template and no --origin, before writing', async () => {
    await withoutTemplate(async () => {
      await expect(createLocalAdmin(readsOnly, { slug: 'acme', email: 'a@example.com', create: true }))
        .rejects.toThrow(/no address to put in the invite link/)
    })
  })

  it('names both fixes in the refusal', async () => {
    await withoutTemplate(async () => {
      const err = await createLocalAdmin(readsOnly, { slug: 'acme', email: 'a@example.com', create: true })
        .catch((e: Error) => e)
      expect((err as Error).message).toContain('--origin')
      expect((err as Error).message).toContain(TENANT_URL_TEMPLATE_ENV)
    })
  })

  it('reports an unknown tenant before a missing template', async () => {
    // Both refuse before writing, and the more specific operator error should be reported.
    await withoutTemplate(async () => {
      await expect(createLocalAdmin(readsOnly, { slug: 'typoed-slug', email: 'a@example.com' }))
        .rejects.toThrow(/--create/)
    })
  })

  it('accepts --origin without a template', async () => {
    // The single-host case.
    await withoutTemplate(async () => {
      const err = await createLocalAdmin(readsOnly, {
        slug: 'acme', email: 'a@example.com', create: true, origin: 'https://wiki.example.com',
      }).catch((e: Error) => e)
      expect((err as Error).message, 'the refusal must not be about the address').not.toMatch(/no address/)
      expect((err as Error).message, 'it got past the address and tried to write').toMatch(/a write ran/)
    })
  })
})
