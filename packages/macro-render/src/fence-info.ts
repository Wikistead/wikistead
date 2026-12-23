// Code-fence info strings:
//
//   ```<lang> [attr ...]
//
// where each attr is `key="value"`, `key='value'`, a bare flag, or `{1,3-5}` line ranges. Unknown
// attributes are kept on `extra` so they survive a round-trip.

export type FenceAlign = "left" | "center" | "right";

export interface FenceInfo {
  lang: string;
  title?: string;
  showLineNumbers?: boolean;
  highlight?: ReadonlyArray<readonly [number, number]>; // inclusive, 1-based
  // Diagram alignment. Center is the default and is not serialized.
  align?: FenceAlign;
  extra: string[];
}

// Splits on whitespace, respecting quotes and {…}.
function tokenize(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  const ws = (c: string) => c === " " || c === "\t";
  while (i < s.length) {
    while (i < s.length && ws(s[i]!)) i++;
    if (i >= s.length) break;
    let tok = "";
    if (s[i] === "{") {
      while (i < s.length && s[i] !== "}") { tok += s[i]!; i++; }
      if (i < s.length) { tok += s[i]!; i++; } // closing }
    } else {
      while (i < s.length && !ws(s[i]!)) {
        const c = s[i]!;
        if (c === '"' || c === "'") {
          tok += c; i++;
          while (i < s.length && s[i] !== c) { tok += s[i]!; i++; }
          if (i < s.length) { tok += s[i]!; i++; } // closing quote
        } else { tok += c; i++; }
      }
    }
    out.push(tok);
  }
  return out;
}

// "{1,3-5}" → [[1,1],[3,5]]; invalid parts are skipped.
function parseRanges(tok: string): ReadonlyArray<readonly [number, number]> | undefined {
  const inner = tok.replace(/^\{|\}$/g, "");
  const ranges: [number, number][] = [];
  for (const part of inner.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(p);
    if (!m) continue;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    ranges.push(a <= b ? [a, b] : [b, a]);
  }
  return ranges.length ? ranges : undefined;
}

const FENCE_RE = /^\s*(?:`{3,}|~{3,})\s*(.*)$/;

// A fence without a language can start with an attribute (serializeFenceInfo writes that shape
// when lang is ""), so an attribute-shaped first token is not a language.
const attrShaped = (t: string) => t.startsWith("{") || t.includes("=") || t === "showLineNumbers";

// Parses the info string after the fence markers, e.g. `ts title="app.ts" showLineNumbers {1,3-5}`.
export function parseFenceInfo(info: string): FenceInfo {
  const toks = tokenize(info.trim());
  const hasLang = toks.length > 0 && !attrShaped(toks[0]!);
  const out: FenceInfo = { lang: hasLang ? toks[0]! : "", extra: [] };
  for (let k = hasLang ? 1 : 0; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.startsWith("{")) {
      const r = parseRanges(t);
      if (r) out.highlight = r;
      else out.extra.push(t);
      continue;
    }
    const eq = t.indexOf("=");
    if (eq === -1) {
      if (t === "showLineNumbers") out.showLineNumbers = true;
      else out.extra.push(t);
      continue;
    }
    const key = t.slice(0, eq);
    const raw = t.slice(eq + 1);
    const val = raw.length >= 2 && (raw[0] === '"' || raw[0] === "'") && raw[raw.length - 1] === raw[0] ? raw.slice(1, -1) : raw;
    if (key === "title") out.title = val;
    else if (key === "align" && (val === "left" || val === "center" || val === "right")) out.align = val;
    else out.extra.push(t);
  }
  return out;
}

// Parses a whole opening fence line; null if it is not a fence.
export function parseFenceLine(firstLine: string): FenceInfo | null {
  const m = FENCE_RE.exec(firstLine);
  return m ? parseFenceInfo(m[1]!) : null;
}

const serializeRanges = (r: ReadonlyArray<readonly [number, number]>) =>
  "{" + r.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(",") + "}";

// Inverse of parseFenceInfo; unknown attributes on `extra` are re-emitted.
export function serializeFenceInfo(info: FenceInfo): string {
  const parts = [info.lang];
  if (info.title !== undefined) parts.push(`title="${info.title}"`);
  if (info.showLineNumbers) parts.push("showLineNumbers");
  if (info.highlight && info.highlight.length) parts.push(serializeRanges(info.highlight));
  if (info.align && info.align !== "center") parts.push(`align=${info.align}`);
  parts.push(...info.extra);
  return parts.filter((p) => p !== "").join(" ");
}
