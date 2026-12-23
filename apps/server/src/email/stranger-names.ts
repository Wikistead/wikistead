// Names other people chose, on their way into a mail to somebody who is not a member yet.
//
// An invitation can go to any address and carries two sender-controlled names (workspace and inviter), so it is
// an obvious spam vector. Names are limited to one short line that mail clients will not turn into a link.
// HTML escaping happens in layout.ts.
import { oneLine } from './layout.js'

/** Long enough for a real name, short enough that no sentence fits. */
export const MAX_NAME_IN_MAIL = 48

// An address of any kind: a scheme, `www.`, a mailbox, or a host followed by a path, port or query.
const ADDRESS = /[a-z][a-z0-9+.-]*:\/\/|\bmailto:|\bwww\.|\S@\S+\.\S|[\p{L}\p{N}-]\.[\p{L}]{2,}[/:?#]/iu

/** The name as a mail may show it, or null when there is none or it is really an address (the caller then says it without the name). */
export function strangerName(raw: string | null | undefined): string | null {
  const name = oneLine((raw ?? '').normalize('NFKC'))
  if (!name || ADDRESS.test(name)) return null
  const letters = [...name]
  return letters.length > MAX_NAME_IN_MAIL ? `${letters.slice(0, MAX_NAME_IN_MAIL - 1).join('').trimEnd()}…` : name
}

/** "Acme.com" is a fair workspace name, but mail clients link it on their own. A zero-width non-joiner after the dot stops that. */
export const unlinkable = (name: string): string => name.replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, '.\u200c')
