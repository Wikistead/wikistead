// Abuse filter applied at publish time, where both the new draft (`md`) and the published text are
// available. It only accepts or rejects, never edits content, and returns a static reason code with no
// content in it. All checks are off by default. Rate limits are in abuse-rate.ts and are keyed on the
// share link or guest session, never the raw IP.

export interface AbuseConfig {
  // Reject a publish whose text is smaller than `shrinkRatio` × the published text (0.2 rejects under
  // 20%). NULL = off. Only applies when there is published text.
  readonly shrinkRatio: number | null
  // Only newly added banned words are flagged, so editing a page that already contains one still
  // publishes. CJK words match as substrings and count as added when they occur more often than in the
  // published text, and other words match whole tokens. Empty = off.
  readonly bannedWords: readonly string[]
}

export type AbuseVerdict = { ok: true } | { ok: false; reason: 'mass_delete' | 'banned_content' }

// A "word" token: Unicode letters/numbers/underscore runs. Case-insensitive matching (lowercased).
const WORD_RE = /[\p{L}\p{N}_]+/gu

function tokenSet(s: string): Set<string> {
  const set = new Set<string>()
  for (const m of s.toLowerCase().matchAll(WORD_RE)) set.add(m[0])
  return set
}

// CJK text has no spaces, so whole-token matching would never find a banned word inside a phrase. The
// mode is chosen from the word's script:
//   - a word containing CJK → substring match
//   - otherwise             → whole-token match (so "ass" does not flag "classic")
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const isSubstringWord = (w: string): boolean => CJK_RE.test(w)

// Non-overlapping occurrence count of `needle` in `hay` (both already lowercased).
function countOccurrences(hay: string, needle: string): number {
  let n = 0
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) n += 1
  return n
}

// Pure function. Returns `{ ok: true }` when nothing trips.
export function evaluatePublishAbuse(publishedMd: string | null, md: string, config: AbuseConfig): AbuseVerdict {
  // Mass delete: length ratio against the published text. Ratios outside (0, 1] are treated as off so
  // a bad setting cannot block normal publishes.
  if (config.shrinkRatio != null && config.shrinkRatio > 0 && config.shrinkRatio <= 1 && publishedMd != null && publishedMd.length > 0 && md.length < publishedMd.length * config.shrinkRatio) {
    return { ok: false, reason: 'mass_delete' }
  }
  // Banned words in added content only, with the mode depending on the word's script.
  if (config.bannedWords.length > 0) {
    const banned = [...new Set(config.bannedWords.map((w) => w.toLowerCase()).filter((w) => w.length > 0))]
    if (banned.length > 0) {
      const after = md.toLowerCase()
      const beforeText = (publishedMd ?? '').toLowerCase()
      const tokenBanned = new Set(banned.filter((w) => !isSubstringWord(w)))
      const substringBanned = banned.filter(isSubstringWord)

      // Token mode: words already in the published text are not flagged.
      if (tokenBanned.size > 0) {
        const before = publishedMd ? tokenSet(publishedMd) : new Set<string>()
        for (const m of after.matchAll(WORD_RE)) {
          if (tokenBanned.has(m[0]) && !before.has(m[0])) return { ok: false, reason: 'banned_content' }
        }
      }

      // Substring mode: a word counts as added when it occurs more times than in the published text.
      for (const w of substringBanned) {
        if (countOccurrences(after, w) > countOccurrences(beforeText, w)) return { ok: false, reason: 'banned_content' }
      }
    }
  }
  return { ok: true }
}
