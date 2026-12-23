// The page icon is the `icon:` field of the leading YAML frontmatter, so exports carry it as plain
// Markdown. Mirrors the server's apps/server/src/page-icon.ts.

const ICON_MAX_LEN = 32;
const FENCE_CLOSE = /^(---|\.\.\.)[ \t]*\r?$/;

export function normalizePageIcon(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  if (!s || s.length > ICON_MAX_LEN || /\s/u.test(s)) return null;
  if (!/[\p{Extended_Pictographic}\p{Regional_Indicator}⃣]/u.test(s)) return null;
  if (/[\p{L}\p{N}]{2,}/u.test(s)) return null; // words are left alone
  return s;
}

// Index of the closing fence line of the leading frontmatter, or -1 when the document has none.
function closingLine(lines: string[]): number {
  if (!/^---[ \t]*\r?$/.test(lines[0] ?? "")) return -1;
  for (let i = 1; i < lines.length; i++) if (FENCE_CLOSE.test(lines[i]!)) return i;
  return -1;
}

const ICON_LINE = /^icon[ \t]*:[ \t]*(.*?)[ \t]*\r?$/;

export function extractFrontmatterIcon(doc: string | null | undefined): string | null {
  if (!doc) return null;
  const lines = doc.split("\n");
  const close = closingLine(lines);
  for (let i = 1; i < close; i++) {
    const m = ICON_LINE.exec(lines[i]!);
    if (m) return normalizePageIcon(m[1]!);
  }
  return null;
}

export interface TextChange { from: number; to: number; insert: string }

/**
 * The single text edit that sets (or with null, removes) the frontmatter icon, leaving other lines
 * untouched. Removing the only field drops the whole `---` block. Returns null if nothing changes.
 */
export function iconChange(doc: string, icon: string | null): TextChange | null {
  const value = icon == null ? null : normalizePageIcon(icon);
  if (icon != null && value == null) return null;
  const lines = doc.split("\n");
  const close = closingLine(lines);
  const offsetOf = (line: number) => lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
  if (close < 0) {
    return value == null ? null : { from: 0, to: 0, insert: `---\nicon: ${value}\n---\n` };
  }
  for (let i = 1; i < close; i++) {
    if (!ICON_LINE.test(lines[i]!)) continue;
    const from = offsetOf(i);
    const to = from + lines[i]!.length + 1; // the line and its newline
    if (value != null) {
      if (normalizePageIcon(ICON_LINE.exec(lines[i]!)![1]!) === value) return null;
      return { from, to: to - 1, insert: `icon: ${value}` };
    }
    if (close === 2) {
      // `icon:` was the block's only field: drop the whole block and its trailing newline.
      const end = offsetOf(close) + lines[close]!.length;
      return { from: 0, to: Math.min(doc.length, end + 1), insert: "" };
    }
    return { from, to, insert: "" };
  }
  if (value == null) return null;
  const at = lines[0]!.length + 1;
  return { from: at, to: at, insert: `icon: ${value}\n` };
}

export function applyChange(doc: string, c: TextChange): string {
  return doc.slice(0, c.from) + c.insert + doc.slice(c.to);
}
