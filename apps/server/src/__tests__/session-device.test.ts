// The coarse device label ("Chrome · macOS") shown in the member's session list. Checks that the parser
// returns only a browser and OS from its own tables (never the raw User-Agent), and that the label is stored
// and listed.
import { TEST_VALKEY_URL } from './helpers/valkey-url.js'
import { describe, it, expect, afterAll } from 'vitest'
import IORedis from 'ioredis'
import { coarseDevice } from '../auth/user-agent.js'
import { createSession, listMemberSessions } from '../auth/session.js'

const UA = {
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
  edgeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 Edg/129.0.0.0',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0',
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36',
  chromeIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/129.0.0.0 Mobile/15E148 Safari/604.1',
  operaWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 OPR/114.0.0.0',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
}

describe('coarseDevice', () => {
  it.each([
    [UA.chromeMac, 'Chrome · macOS'],
    [UA.edgeWin, 'Edge · Windows'],
    [UA.firefoxLinux, 'Firefox · Linux'],
    [UA.safariIphone, 'Safari · iOS'],
    [UA.chromeAndroid, 'Chrome · Android'],
    [UA.chromeIos, 'Chrome · iOS'],
    [UA.operaWin, 'Opera · Windows'],
    [UA.safariMac, 'Safari · macOS'],
  ])('%s → %s', (ua, label) => {
    expect(coarseDevice(ua)).toBe(label)
  })

  it('answers null rather than guessing', () => {
    expect(coarseDevice(undefined)).toBeNull()
    expect(coarseDevice('')).toBeNull()
    expect(coarseDevice('curl/8.5.0')).toBeNull()
    expect(coarseDevice(['Chrome/1'])).toBeNull()
    expect(coarseDevice('x'.repeat(5000) + ' Chrome/1')).toBeNull()
  })

  it('never echoes any part of the input', () => {
    const hostile = 'Mozilla/5.0 (Windows NT 10.0) Chrome/1 <script>alert(1)</script> secret-token-123'
    const out = coarseDevice(hostile)!
    expect(out).toBe('Chrome · Windows')
    expect(out).not.toMatch(/script|secret|NT 10/)
  })
})

describe('the label survives the store', () => {
  const valkey = new IORedis(TEST_VALKEY_URL)
  const T = `tenant_device_${Date.now().toString(36)}`
  afterAll(async () => {
    await valkey.del(`member-sess:${T}:u1`).catch(() => {})
    await valkey.quit()
  })

  it('is listed for a session that recorded one, and null for one that did not', async () => {
    const withDevice = await createSession(valkey, { tenantId: T, sub: 'u1', device: coarseDevice(UA.chromeMac) })
    const without = await createSession(valkey, { tenantId: T, sub: 'u1' })
    const rows = await listMemberSessions(valkey, T, 'u1', withDevice)
    const raw = await valkey.get(`sess:${withDevice}`)
    expect(raw, 'raw User-Agent should not be stored').not.toContain('AppleWebKit')
    expect(rows.find((r) => r.current)?.device).toBe('Chrome · macOS')
    expect(rows.find((r) => !r.current)?.device).toBeNull()
    await valkey.del(`sess:${withDevice}`, `sess:${without}`)
  }, 60_000)
})
