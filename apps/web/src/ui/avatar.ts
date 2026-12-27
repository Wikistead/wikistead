// Shared avatar primitives for users, spaces and collab cursors: a picture if one exists, else an
// initials chip whose colour is derived from a stable string, so it is the same across reloads and peers.

// FNV-1a: small, stable and well distributed. `>>> 0` keeps it an unsigned 32-bit int.
function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Some callers hold a member as `user:<sub>` and others as the bare sub. Both must give one colour.
const hueOf = (seed: string) => hashString(seed.replace(/^user:/, "") || "?") % 360;

// Background colour for an initials avatar. Fixed saturation and lightness keep white text readable at
// any hue.
export function colorFromString(seed: string): string {
  const hue = hueOf(seed);
  return `hsl(${hue} 58% 45%)`;
}

// The same colour as hex. WebGL renderers (sigma in the local graph) do not parse `hsl()`, so both the
// graph and the DOM legend use this.
export function colorHexFromString(seed: string): string {
  const hue = hueOf(seed);
  return hslToHex(hue, 58, 45);
}

// Minimal HSL→#rrggbb for the fixed S/L above.
function hslToHex(h: number, s: number, l: number): string {
  const sN = s / 100;
  const lN = l / 100;
  const c = (1 - Math.abs(2 * lN - 1)) * sN;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lN - c / 2;
  const [r, g, b] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const hex = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

// 1–2 letter monogram. Two words: first letters of the first and last ("Ada Lovelace" → "AL"). One
// word: its first 1–2 characters. CJK and emoji names use a single glyph. Falls back to "?".
export function initials(name: string): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "?";
  const graphemes = Array.from(trimmed);
  // Non-ASCII names use one glyph: a leading letter, or else the first non-ASCII glyph (so "246 …"
  // followed by CJK yields the CJK character). Mixed-width pairs render at unstable widths.
  if (graphemes.some((g) => /[^\x00-\x7F]/.test(g))) {
    const first = graphemes[0]!;
    if (/\p{L}/u.test(first)) return first;
    return graphemes.find((g) => /[^\x00-\x7F]/.test(g)) ?? first;
  }
  // ASCII: first letters of the first and last words, or the first 1–2 characters of a single word.
  const words = trimmed.split(/\s+/);
  if (words.length >= 2) return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  return trimmed.slice(0, 2).toUpperCase();
}
