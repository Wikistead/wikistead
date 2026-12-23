// The generated entitlement-levers doc: the catalog matches the resolver's levers, and rendering is
// deterministic.

import { describe, it, expect } from 'vitest'
import { LEVER_CATALOG, UNLIMITED, renderEntitlementsMarkdown } from '@wikistead/entitlements'

describe('entitlement levers doc', () => {
  it('the catalog covers exactly the resolver levers', () => {
    const catalogKeys = Object.keys(LEVER_CATALOG).sort()
    const leverKeys = Object.keys(UNLIMITED).sort()
    // The Record<keyof Entitlements> type covers the interface side. This covers UNLIMITED.
    expect(catalogKeys).toEqual(leverKeys)
  })

  it('an unshipped lever is not listed as a feature a plan includes', () => {
    const md = renderEntitlementsMarkdown()
    const unshipped = Object.entries(LEVER_CATALOG).filter(([, d]) => d.unshipped).map(([k]) => k)
    expect(unshipped).toContain('maxInstalledExtensions')
    for (const key of unshipped) expect(md, key).not.toContain(`(\`${key}\`)`)
    expect(md).toContain('(`webhooks`)') // a shipped lever is still listed
  })

  it('every lever has non-empty doc fields', () => {
    for (const [key, doc] of Object.entries(LEVER_CATALOG)) {
      expect(doc.title, key).toBeTruthy()
      expect(doc.summary, key).toBeTruthy()
      expect(doc.enforcedAt, key).toBeTruthy()
      expect(doc.downgrade, key).toBeTruthy()
    }
  })

  it('render is deterministic and lists every shipped lever key', () => {
    const a = renderEntitlementsMarkdown()
    const b = renderEntitlementsMarkdown()
    expect(a).toBe(b) // reproducible (no Date/locale dependence)
    for (const key of Object.keys(LEVER_CATALOG).filter((k) => !LEVER_CATALOG[k as keyof typeof LEVER_CATALOG].unshipped)) {
      expect(a).toContain(`\`${key}\``)
    }
    expect(a).toContain('AUTO-GENERATED')
  })

  // `UNLIMITED[key] === true` does not mean self-host has the code. Levers marked 'cloud' must not
  // show as available there.
  it('a lever marked cloud is never marked available in the self-host column', () => {
    const rendered = renderEntitlementsMarkdown()
    const moduleOnlyKeys = Object.entries(LEVER_CATALOG)
      .filter(([, doc]) => doc.edition === 'cloud')
      .map(([key]) => key)
    expect(moduleOnlyKeys.length).toBeGreaterThan(0) // the catalog must contain module-only levers
    for (const key of moduleOnlyKeys) {
      const row = rendered.split('\n').find((line) => line.includes(`\`${key}\``))
      expect(row, key).toBeTruthy()
      expect(row, key).not.toMatch(/\|\s*Enabled\s*\|/)
      expect(row, key).toContain('Not included')
    }
  })
})
