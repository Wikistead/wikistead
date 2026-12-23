// The display name must be escaped: the unsubscribe page is same-origin HTML.
import { describe, it, expect } from 'vitest'
import { renderMail, brandName, brandLogoUrl, esc, wearsProductLockup } from '../email/layout.js'
import type { EmailBranding } from '../email/outbox.js'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'

// A minimal mail: one paragraph and one footer line.
const shell = (branding: EmailBranding, baseUrl: string | null = 'https://x.test') =>
  renderMail({ branding, baseUrl, lang: 'en', subject: 's', blocks: [{ p: 'b' }], footer: { text: 'f' } })

const base: EmailBranding = { productName: 'Wikistead', displayName: null, logoUrl: null, whitelabel: false }

describe('mail branding', () => {
  it('prefers the tenant name over the product name', () => {
    expect(brandName({ ...base, displayName: 'Acme Wiki' })).toBe('Acme Wiki')
    expect(brandName(base), 'and the deployment name is the fallback').toBe('Wikistead')
    expect(brandName({ ...base, displayName: '   ' }), 'blank is not a name').toBe('Wikistead')
  })

  it('serves the tenant logo through /api and the bundled mark directly', () => {
    expect(brandLogoUrl({ ...base, logoUrl: '/branding/logo' }, 'https://x.test')).toBe('https://x.test/api/branding/logo')
    expect(brandLogoUrl(base, 'https://x.test'), 'bundled mark is an SPA asset').toBe('https://x.test/icon-email.png')
  })

  it('falls back to the bundled mark for an unentitled tenant', () => {
    // getTenantBranding strips logoUrl when the plan is not entitled.
    const html = shell({ ...base, displayName: 'Acme', logoUrl: null }).html
    expect(html).toContain('icon-email.png')
  })
})

describe('bundled fallback mark', () => {
  // A PNG, because Gmail does not render SVG images. It is a plain export of the product mark, so
  // it must keep its transparent background.
  const url = brandLogoUrl(base, 'https://x.test')
  const file = url.slice('https://x.test/'.length)
  const asset = resolve(import.meta.dirname, '../../../web/public', file)

  it('is a PNG that exists in the SPA public root', () => {
    expect(url, 'Gmail draws nothing for an SVG <img>').not.toMatch(/\.svg$/)
    expect(url).toMatch(/\.png$/)
    expect(existsSync(asset), `${file} is served from apps/web/public and must be committed`).toBe(true)
  })

  it('has a transparent background', () => {
    const png = readFileSync(asset)
    // IHDR: width(4) height(4) bitDepth(1) colourType(1). Transparency is either an alpha channel
    // (colour-type bit 2) or, for palette images, a tRNS chunk.
    const alphaChannel = (png[25]! & 4) === 4
    const paletteTransparency = png.includes(Buffer.from('tRNS'))
    expect(alphaChannel || paletteTransparency, 'an opaque export means something was painted behind the mark').toBe(true)
  })
})

describe('product logo lockup', () => {
  const render = (b: EmailBranding) => shell(b).html

  it('uses the lockup PNG for the product default', () => {
    const html = render(base)
    expect(html).toContain('<img class="wm-mark" src="https://x.test/logo-email.png" alt="Wikistead" width="100" height="24"')
    expect(html, 'no <strong> name beside it').not.toContain('<strong')
    expect(html).not.toContain('icon-email.png')
  })

  it('uses mark plus text for tenant or deployment branding', () => {
    expect(wearsProductLockup({ ...base, displayName: 'Acme' })).toBe(false)
    expect(wearsProductLockup({ ...base, logoUrl: '/branding/logo' })).toBe(false)
    expect(wearsProductLockup({ ...base, productName: 'Acme Docs' })).toBe(false)
    expect(wearsProductLockup({ ...base, displayName: '   ' }), 'blank is not a name').toBe(true)
    expect(render({ ...base, productName: 'Acme Docs' })).toContain('<strong style="vertical-align:middle">Acme Docs</strong>')
  })
})

describe('display name escaping', () => {
  const hostile = '<script>alert(1)</script>'

  it('in the HTML shell', () => {
    const html = shell({ ...base, displayName: hostile }).html
    expect(html, 'the name is text, not markup').not.toContain('<script>')
    expect(html).toContain(esc(hostile))
  })

  it('in the alt attribute', () => {
    const html = shell({ ...base, displayName: 'a" onerror="x' }).html
    expect(html).not.toContain('onerror="x"')
    expect(html).toContain('&quot;')
  })
})

describe('Powered by line', () => {
  it('is shown for a free tenant', () => {
    expect(shell(base).html).toContain('Powered by Wikistead')
    expect(shell(base).text).toContain('Powered by Wikistead')
  })

  it('is hidden for a white-label tenant', () => {
    const b = { ...base, whitelabel: true }
    expect(shell(b).html).not.toContain('Powered by')
    expect(shell(b).text).not.toContain('Powered by')
  })
})
