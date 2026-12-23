// Redact URLs for request logs: keep the path, drop credentials.
//
//  - The query string is dropped entirely, since resets, invites and OAuth callbacks carry secrets there.
//  - Everything after `/share/` and `/share-links/` is dropped: a share link's id is the credential.
//  - A path that percent-encodes a slash or an ASCII letter/digit is masked whole, so `/%73hare/<id>`
//    cannot bypass the rule above. UTF-8 bytes (>= %80) are untouched.
//
// The same rules are duplicated in apps/web/nginx.conf, the Caddyfiles and the ingress values.
const NEEDLESS_ENCODING = /%(?:2f|[46][1-9a-f]|[57][0-9a])/i
const SECRET_TAIL = /^(.*?\/(?:share|share-links)\/+)[^/].*$/i

export function maskLogUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  const path = url.split('?', 1)[0]!
  if (NEEDLESS_ENCODING.test(path)) return '[masked]'
  return path.replace(SECRET_TAIL, '$1[masked]')
}

/** Enough of a share link's id to find its row but too little to open the link. */
export const maskLinkId = (id: string): string => `${id.slice(0, 8)}…`

/** Redact a serialized log line, since OpenFGA errors quote tuples such as `share_link:<id>`. */
export const maskLogLine = (line: string): string => line.replace(/share_link:([A-Za-z0-9-]{8})[A-Za-z0-9-]+/g, 'share_link:$1…')
