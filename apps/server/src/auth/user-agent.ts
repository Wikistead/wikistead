// A coarse browser label ("Chrome · macOS") for the member's session list. The raw User-Agent is never
// stored because its detail makes it a fingerprint. No IP address is kept either.
//
// Order matters: most browsers also claim to be others ("Edg/… Chrome/… Safari/…"), so more specific
// tokens come first.

const BROWSERS: [RegExp, string][] = [
  [/\bEdgA?\/|\bEdgiOS\//, 'Edge'],
  [/\bOPR\/|\bOpera\b/, 'Opera'],
  [/\bVivaldi\//, 'Vivaldi'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\bFirefox\/|\bFxiOS\//, 'Firefox'],
  [/\bChrome\/|\bCriOS\/|\bChromium\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
]

const SYSTEMS: [RegExp, string][] = [
  [/\biPhone|\biPad|\biPod/, 'iOS'],
  [/\bAndroid\b/, 'Android'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
]

/** Long enough for any real UA; a longer header is not worth running regexes over. */
const MAX_UA_LENGTH = 1024

/**
 * `"Chrome · macOS"`, `"Firefox"`, `"Windows"`, or `null` when neither half is recognised (or there is
 * no header). Never echoes any part of the input: the output is always built from the two tables.
 */
export function coarseDevice(ua: unknown): string | null {
  if (typeof ua !== 'string' || ua.length === 0 || ua.length > MAX_UA_LENGTH) return null
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1]
  const system = SYSTEMS.find(([re]) => re.test(ua))?.[1]
  const parts = [browser, system].filter((p): p is string => !!p)
  return parts.length > 0 ? parts.join(' · ') : null
}
