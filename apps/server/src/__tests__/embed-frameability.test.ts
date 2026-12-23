import { describe, it, expect, beforeEach } from 'vitest'
import {
  checkFrameability, EmbedFrameabilityDeniedError, clearFrameabilityCache,
  isHostAllowlisted, parseFrameAncestorsRefuses, xFrameOptionsRefuses,
  PROBE_UNREACHABLE, KNOWN_MECHANISMS,
} from '../embed-frameability.js'

const fga = (viewable: boolean) => ({ check: async () => ({ allowed: viewable }) }) as never

function stubFetcher(headers: Record<string, string> = {}) {
  const calls: string[] = []
  const fetcher = async (url: string) => {
    calls.push(url)
    return new Response(null, { headers })
  }
  return { fetcher, calls }
}

const ALLOW = ['embed.example.com']
const base = { principal: 'user:u', pageId: 'ok', url: 'https://embed.example.com/x', allowlist: ALLOW }

beforeEach(clearFrameabilityCache)

describe('checkFrameability', () => {
  it('refuses X-Frame-Options DENY and SAMEORIGIN and allows a page with neither header', async () => {
    const deny = stubFetcher({ 'x-frame-options': 'DENY' })
    expect((await checkFrameability({ fga: fga(true), fetcher: deny.fetcher }, base)).verdict).toBe('refused')
    const same = stubFetcher({ 'x-frame-options': 'SAMEORIGIN' })
    expect((await checkFrameability({ fga: fga(true), fetcher: same.fetcher }, { ...base, url: 'https://embed.example.com/y' })).verdict).toBe('refused')
    const clean = stubFetcher({})
    expect((await checkFrameability({ fga: fga(true), fetcher: clean.fetcher }, { ...base, url: 'https://embed.example.com/z' })).verdict).toBe('embeddable')
  })

  it("a frame-ancestors CSP refuses even with no X-Frame-Options, and a wildcard does not", async () => {
    const closed = stubFetcher({ 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" })
    expect((await checkFrameability({ fga: fga(true), fetcher: closed.fetcher }, base)).verdict).toBe('refused')
    const open = stubFetcher({ 'content-security-policy': 'frame-ancestors *' })
    expect((await checkFrameability({ fga: fga(true), fetcher: open.fetcher }, { ...base, url: 'https://embed.example.com/open' })).verdict).toBe('embeddable')
  })


  it('refuses a non-allowlisted host without fetching', async () => {
    const { fetcher, calls } = stubFetcher({})
    await expect(checkFrameability({ fga: fga(true), fetcher }, { ...base, allowlist: [] })).rejects.toBeInstanceOf(EmbedFrameabilityDeniedError)
    expect(calls).toHaveLength(0)
  })

  it('denies a non-viewer before any fetch', async () => {
    const { fetcher, calls } = stubFetcher({})
    await expect(checkFrameability({ fga: fga(false), fetcher }, base)).rejects.toMatchObject({ statusCode: 404 })
    expect(calls).toHaveLength(0)
  })

  it('treats a fetch error as embeddable', async () => {
    const throwing = async () => { throw new Error('timeout') }
    const r = await checkFrameability({ fga: fga(true), fetcher: throwing }, base)
    expect(r.verdict).toBe('embeddable')
  })

  it('caches results per full URL', async () => {
    const { fetcher, calls } = stubFetcher({ 'x-frame-options': 'DENY' })
    await checkFrameability({ fga: fga(true), fetcher }, base)
    await checkFrameability({ fga: fga(true), fetcher }, base)
    expect(calls).toHaveLength(1) // second call served from cache
    await checkFrameability({ fga: fga(true), fetcher }, { ...base, url: 'https://embed.example.com/other-path' })
    expect(calls).toHaveLength(2) // another URL on the same host is a separate entry
  })

  it('refuses known shorteners without fetching', async () => {
    const { fetcher, calls } = stubFetcher({}) // would report embeddable if fetched
    const r = await checkFrameability({ fga: fga(true), fetcher }, { ...base, url: 'https://maps.app.goo.gl/abc123', allowlist: ['maps.app.goo.gl'] })
    expect(r.verdict).toBe('refused')
    expect(calls).toHaveLength(0)
  })
})

describe('isHostAllowlisted (mirrors embed.ts client-side isAllowlistedEmbed)', () => {
  it('matches exact hosts and subdomains and refuses look-alikes', () => {
    expect(isHostAllowlisted('embed.example.com', ['embed.example.com'])).toBe(true)
    expect(isHostAllowlisted('www.embed.example.com', ['embed.example.com'])).toBe(true)
    expect(isHostAllowlisted('evilembed.example.com', ['embed.example.com'])).toBe(false)
  })
})

describe('probe-unreachable entries', () => {
  it('every reason is a known mechanism', () => {
    expect(PROBE_UNREACHABLE.length, 'the table is non-empty').toBeGreaterThan(0)
    for (const e of PROBE_UNREACHABLE) expect((KNOWN_MECHANISMS as readonly string[])).toContain(e.reason)
  })

  it('a vendor name is not a known mechanism', () => {
    const bypassed = { ...PROBE_UNREACHABLE[0]!, reason: 'Google' } as unknown as { reason: string }
    expect((KNOWN_MECHANISMS as readonly string[]).includes(bypassed.reason), 'a vendor name must not be a known mechanism').toBe(false)
  })
})
