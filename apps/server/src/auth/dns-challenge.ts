import { promises as dns } from 'node:dns'

// DNS TXT ownership check shared by custom domains and enrolment domains. Nothing else may mark a domain
// verified. A tenant proves ownership by publishing its per-domain token at `_wikistead-challenge.<domain>`.
export const CHALLENGE_PREFIX = '_wikistead-challenge'

export type ResolveTxt = (name: string) => Promise<string[][]>

// Whether the expected token is published for `domain`. DNS failures return false and never throw.
export async function txtChallengePresent(domain: string, expectedToken: string, resolveTxt: ResolveTxt = dns.resolveTxt): Promise<boolean> {
  const records = await resolveTxt(`${CHALLENGE_PREFIX}.${domain}`).catch(() => [] as string[][])
  // TXT records may be split into 255-byte chunks, so join them before comparing.
  return records.some((chunks) => chunks.join('').trim() === expectedToken)
}
