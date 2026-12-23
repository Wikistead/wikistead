// Password blocklist (NIST SP 800-63B-4 §3.1.1.2), applied to the whole password everywhere one is set.
//   1. Offline rules: repeats, keyboard and alphabet runs, "common word + digits/symbols". There is
//      no bundled corpus because no suitably licensed list was available.
//   2. Pwned Passwords range API (k-anonymity, padded responses). Off by default.
// A lookup failure fails open and is logged, so a third-party outage cannot block sign-up or recovery.
import { createHash } from 'node:crypto'
import { productName } from '../product-name.js'

export type BlocklistVerdict = 'ok' | 'common' | 'breached'

const RANGE_URL = 'https://api.pwnedpasswords.com/range/'
const DEFAULT_TIMEOUT_MS = 2500

interface WarnLog { warn: (o: Record<string, unknown>, msg: string) => void }

export interface BlocklistOptions {
  /** Whether the HIBP lookup runs when PASSWORD_BREACH_CHECK is unset. False unless a module sets it. */
  lookupDefault?: boolean
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  timeoutMs?: number
  log?: WarnLog
}

let processLookupDefault = false
/** Turns the lookup on by default for every route in this process. Otherwise unset stays off. */
export function setBreachLookupDefault(on: boolean): void { processLookupDefault = on }

/** PASSWORD_BREACH_CHECK: on/off (true/false/1/0/yes/no accepted). Unset or unrecognised falls back to the default. */
export function breachLookupEnabled(env: NodeJS.ProcessEnv = process.env, lookupDefault = processLookupDefault): boolean {
  const raw = env.PASSWORD_BREACH_CHECK?.trim().toLowerCase()
  if (raw === undefined || raw === '') return lookupDefault
  if (['on', 'true', '1', 'yes'].includes(raw)) return true
  if (['off', 'false', '0', 'no'].includes(raw)) return false
  return lookupDefault
}

// Layer 1: rules
const RUNS = [
  '0123456789', '9876543210', 'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba',
  'qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'qwertyuiopasdfghjklzxcvbnm', 'azertyuiop', 'qwertzuiop',
  '1qaz2wsx3edc4rfv', '1q2w3e4r5t6y7u8i9o0p',
]

// Hand-written vocabulary.
const WORDS = new Set([
  'password', 'passcode', 'passphrase', 'pass', 'word', 'qwerty', 'qwertyuiop', 'qwertz', 'azerty', 'asdfgh', 'asdfghjkl', 'zxcvbn',
  'letmein', 'welcome', 'iloveyou', 'ilove', 'you', 'admin', 'administrator', 'root', 'login', 'master', 'monkey', 'dragon',
  'football', 'baseball', 'soccer', 'hockey', 'sunshine', 'princess', 'superman', 'batman', 'trustno', 'shadow', 'michael',
  'jennifer', 'secret', 'changeme', 'default', 'guest', 'user', 'test', 'testing', 'hello', 'freedom', 'whatever', 'starwars',
  'computer', 'internet', 'google', 'wiki', 'lovely', 'charlie', 'summer', 'winter', 'abc', 'abcdef', 'abcdefgh',
  'temp', 'temporary', 'newpassword', 'new', 'my', 'the', 'is', 'mypassword', 'company', 'office', 'service', 'system',
])

const LEET: Record<string, string> = { '0': 'o', '1': 'l', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' }

function isRepeatedUnit(s: string): boolean {
  for (let n = 1; n <= 4 && n * 3 <= s.length; n++) {
    const unit = s.slice(0, n)
    if (unit.repeat(Math.ceil(s.length / n)).slice(0, s.length) === s) return true
  }
  return false
}

function isRun(s: string): boolean {
  return RUNS.some((r) => (r + r + r).includes(s))
}

// The product name is a context-specific word (NIST §3.1.1.2).
const isWord = (w: string) => WORDS.has(w) || w === productName().toLowerCase()

function segments(s: string, maxParts: number): boolean {
  if (s === '') return true
  if (maxParts === 0) return false
  for (let i = 3; i <= s.length; i++) {
    if (isWord(s.slice(0, i)) && segments(s.slice(i), maxParts - 1)) return true
  }
  return false
}

/** True when the whole password is a constructed, commonly guessed shape. No network. */
export function isCommonPasswordShape(password: string): boolean {
  const pw = password.normalize('NFKC').toLowerCase()
  if (isRepeatedUnit(pw) || isRun(pw)) return true
  // Strip trailing digits/symbols and fold look-alike characters.
  const core = pw.replace(/[0-9!@#$%^&*._\-+=?]+$/u, '')
  if (core === '') return false
  const folded = [...core].map((c) => LEET[c] ?? c).join('')
  return segments(folded, 2) || segments(core, 2)
}

// Layer 2: Pwned Passwords range API
async function appearsInBreach(password: string, o: BlocklistOptions): Promise<boolean> {
  const sha1 = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase()
  const prefix = sha1.slice(0, 5)
  const suffix = sha1.slice(5)
  const f = o.fetchImpl ?? globalThis.fetch
  const res = await f(`${RANGE_URL}${prefix}`, {
    headers: { 'Add-Padding': 'true' },
    signal: AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`range lookup answered ${res.status}`)
  const body = await res.text()
  for (const line of body.split('\n')) {
    const [s, count] = line.trim().split(':')
    if (s?.toUpperCase() === suffix) return Number(count) > 0
  }
  return false
}

/**
 * The one check every password-setting path calls after the length policy. Never throws: a lookup that fails
 * is logged and the local verdict stands. Never logs or returns the password.
 */
export async function checkPasswordBlocklist(password: string, o: BlocklistOptions = {}): Promise<BlocklistVerdict> {
  if (isCommonPasswordShape(password)) return 'common'
  if (!breachLookupEnabled(o.env ?? process.env, o.lookupDefault ?? processLookupDefault)) return 'ok'
  try {
    return (await appearsInBreach(password, o)) ? 'breached' : 'ok'
  } catch (err) {
    const msg = 'password breach lookup unavailable; allowing the password (fail open)'
    const detail = { err: err instanceof Error ? err.message : String(err) }
    if (o.log) o.log.warn(detail, msg)
    else console.warn(`[password-blocklist] ${msg}`, detail)
    return 'ok'
  }
}
