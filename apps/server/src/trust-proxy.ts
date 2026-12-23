import { isIP } from 'node:net'

// Which peers the server believes when they say who the client is.
//
// Every per-IP limiter keys on `req.ip`. Trusting every hop makes that the leftmost X-Forwarded-For
// entry, which the client writes, so one changed header sidesteps them all. Naming the proxies instead
// makes Fastify walk the header from the right and stop at the first untrusted address.
//
// TRUST_PROXY:
//   unset / "" / "false" / "0"   trust nobody (default): req.ip is the socket address. Right for a
//                                directly reachable server, and for dev.
//   "true"                       trust every hop. Spoofable, so only for dev or a closed network.
//   "<n>"                        trust n proxies between the client and this server.
//   "a,b,c"                      trust exactly these: IPv4/IPv6 addresses or CIDR ranges, or
//                                `loopback`, `linklocal`, `uniquelocal` (the private ranges).
// Anything else is a boot error, never a fallback to trusting everything.
export type TrustProxySetting = boolean | string[] | ((address: string, hop: number) => boolean)

const KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal'])

function isAddressOrCidr(token: string): boolean {
  const [addr, bits, extra] = token.split('/')
  if (extra !== undefined) return false
  const version = isIP(addr ?? '')
  if (version === 0) return false
  if (bits === undefined) return true
  if (!/^\d{1,3}$/.test(bits)) return false
  return Number(bits) <= (version === 4 ? 32 : 128)
}

export function parseTrustProxy(raw: string | undefined): TrustProxySetting {
  const value = (raw ?? '').trim()
  if (value === '' || /^(false|off|no|0)$/i.test(value)) return false
  if (/^(true|on|yes)$/i.test(value)) return true
  if (/^\d+$/.test(value)) {
    // A hop count is passed as a function because Fastify's numeric setting is broken: in the version used
    // here, `trustProxy: n` silently trusts nobody for any n. `(_, hop) => hop < n` trusts the first n hops.
    const hops = Number(value)
    return (_address: string, hop: number) => hop < hops
  }
  const tokens = value.split(',').map((t) => t.trim()).filter(Boolean)
  const bad = tokens.filter((t) => !KEYWORDS.has(t) && !isAddressOrCidr(t))
  if (tokens.length === 0 || bad.length > 0) {
    throw new Error(
      `TRUST_PROXY: cannot read ${JSON.stringify(raw)}${bad.length ? ` (bad entr${bad.length > 1 ? 'ies' : 'y'}: ${bad.map((b) => JSON.stringify(b)).join(', ')})` : ''}. ` +
      'Use "false" (default), "true", a hop count, or a comma-separated list of addresses, CIDR ranges, ' +
      'loopback, linklocal, uniquelocal.',
    )
  }
  return tokens
}
