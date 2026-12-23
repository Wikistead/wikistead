import { describe, it, expect } from 'vitest'
import { resolveEmbed, EmbedDeniedError, MAX_EMBED_BYTES } from '../embed-resolve.js'

// fga whose `view` check returns a fixed answer.
const fga = (viewable: boolean) => ({ check: async () => ({ allowed: viewable }) }) as never

function stubFetcher(body: string, headers: Record<string, string>) {
  const calls: string[] = []
  const fetcher = async (url: string) => {
    calls.push(url)
    return new Response(body, { headers })
  }
  return { fetcher, calls }
}

const ALLOW = ['embed.example.com']
const base = { principal: 'user:u', pageId: 'ok', url: 'https://embed.example.com/x', allowlist: ALLOW }

describe('resolveEmbed', () => {
  it('a non-viewer gets 404 without any fetch', async () => {
    const { fetcher, calls } = stubFetcher('hi', { 'content-type': 'text/html' })
    // 404 so the page's existence isn't revealed. Allowlist rejections use 403.
    await expect(resolveEmbed({ fga: fga(false), fetcher }, base)).rejects.toMatchObject({ statusCode: 404 })
    expect(calls).toHaveLength(0)
  })

  it('a non-allowlisted host is denied without any fetch', async () => {
    const { fetcher, calls } = stubFetcher('hi', { 'content-type': 'text/html' })
    await expect(resolveEmbed({ fga: fga(true), fetcher }, { ...base, allowlist: [] })).rejects.toBeInstanceOf(EmbedDeniedError)
    expect(calls).toHaveLength(0)
    await expect(resolveEmbed({ fga: fga(true), fetcher }, { ...base, url: 'https://evil.example.com/x' })).rejects.toBeInstanceOf(EmbedDeniedError)
    expect(calls).toHaveLength(0)
  })

  // Same subdomain rule as isAllowlistedEmbed, isHostAllowlisted and the /pub frame-src CSP.
  it('resolves subdomains of an allowlisted host and refuses look-alike and suffix-trick hosts', async () => {
    const allowlist = ['example.com']
    const ok = stubFetcher('<p>ok</p>', { 'content-type': 'text/html' })
    for (const url of ['https://example.com/x', 'https://www.example.com/x', 'https://a.b.EXAMPLE.com/x']) {
      await expect(resolveEmbed({ fga: fga(true), fetcher: ok.fetcher }, { ...base, url, allowlist })).resolves.toMatchObject({ body: '<p>ok</p>' })
    }
    expect(ok.calls).toHaveLength(3)
    const deny = stubFetcher('hi', { 'content-type': 'text/html' })
    for (const url of ['https://evilexample.com/x', 'https://example.com.evil.net/x', 'https://notexample.com/x', 'https://example.com@evil.net/x']) {
      await expect(resolveEmbed({ fga: fga(true), fetcher: deny.fetcher }, { ...base, url, allowlist }), url).rejects.toBeInstanceOf(EmbedDeniedError)
    }
    expect(deny.calls).toHaveLength(0)
  })

  it('a viewer + allowlisted host fetches and returns the bounded body', async () => {
    const { fetcher, calls } = stubFetcher('<oembed>ok</oembed>', { 'content-type': 'text/html; charset=utf-8' })
    const r = await resolveEmbed({ fga: fga(true), fetcher }, base)
    expect(calls).toEqual([base.url])
    expect(r).toEqual({ contentType: 'text/html', body: '<oembed>ok</oembed>' })
  })

  it('rejects an unsupported content-type and an over-size embed', async () => {
    const bad = stubFetcher('binary', { 'content-type': 'application/octet-stream' })
    await expect(resolveEmbed({ fga: fga(true), fetcher: bad.fetcher }, base)).rejects.toBeInstanceOf(EmbedDeniedError)
    const big = stubFetcher('x', { 'content-type': 'text/html', 'content-length': String(MAX_EMBED_BYTES + 1) })
    await expect(resolveEmbed({ fga: fga(true), fetcher: big.fetcher }, base)).rejects.toBeInstanceOf(EmbedDeniedError)
  })

  it('cancels the unread body when rejecting on content type or declared size', async () => {
    const cases: Array<Record<string, string>> = [{ 'content-type': 'application/octet-stream' }, { 'content-type': 'text/html', 'content-length': String(MAX_EMBED_BYTES + 1) }]
    for (const headers of cases) {
      let cancelled = 0
      const body = new ReadableStream<Uint8Array>({ pull() {}, cancel() { cancelled++ } })
      const fetcher = async () => new Response(body, { headers })
      await expect(resolveEmbed({ fga: fga(true), fetcher }, base)).rejects.toBeInstanceOf(EmbedDeniedError)
      expect(cancelled, JSON.stringify(headers)).toBe(1)
    }
  })

  it('rejects an over-size body without content-length', async () => {
    // The stream bound must catch it before the whole body is buffered.
    const oversized = 'a'.repeat(MAX_EMBED_BYTES + 1)
    const { fetcher } = stubFetcher(oversized, { 'content-type': 'text/html' })
    await expect(resolveEmbed({ fga: fga(true), fetcher }, base)).rejects.toBeInstanceOf(EmbedDeniedError)
  })

  it('accepts a body exactly at the cap', async () => {
    const atCap = 'a'.repeat(MAX_EMBED_BYTES)
    const { fetcher } = stubFetcher(atCap, { 'content-type': 'text/html' })
    const r = await resolveEmbed({ fga: fga(true), fetcher }, base)
    expect(r.body.length).toBe(MAX_EMBED_BYTES)
  })
})
