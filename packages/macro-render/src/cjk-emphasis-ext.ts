import { parser as baseParser, type MarkdownConfig, type InlineContext } from "@lezer/markdown";

// CJK-friendly emphasis. Under strict CommonMark, `**` next to full-width punctuation often fails the
// flanking rule, which is common in text without spaces. This applies the amendment from
// tats-u/markdown-cjk-friendly (as in markdown-it-cjk-friendly and remark-cjk-friendly):
//
//   left-flanking:  not followed by whitespace, and either not followed by non-CJK punctuation, or
//                   preceded by whitespace, punctuation, a CJK character or an IVS
//   right-flanking: not preceded by whitespace, and either not preceded by non-CJK punctuation, or
//                   followed by whitespace, punctuation or a CJK character
//
// The `_` intraword rule is unchanged apart from using these flanks. ASCII punctuation next to non-CJK
// text keeps the strict result (`a**"b"**c` stays literal). Only rendering changes. Stored Markdown is untouched.

// lezer's own punctuation class (CommonMark 0.31: Unicode P and S categories).
const PUNCTUATION = /[\p{S}\p{P}]/u;
const WHITESPACE = /\s/u;
const HANGUL = /\p{Script=Hangul}/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;

// East Asian Width W / F / H blocks (Unicode UAX 11), approximated by block ranges. Emoji-presentation code points
// are excluded below, as the specification requires.
const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], // Hangul Jamo (leading, W)
  [0x2e80, 0x303e], // CJK Radicals, Kangxi, Ideographic Description, CJK Symbols and Punctuation
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, Hangul Compatibility Jamo, Kanbun, CJK compat
  [0x3400, 0x4dbf], // CJK Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xa000, 0xa4cf], // Yi
  [0xa960, 0xa97f], // Hangul Jamo Extended-A
  [0xac00, 0xd7a3], // Hangul Syllables
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0xfe10, 0xfe19], // Vertical Forms
  [0xfe30, 0xfe6f], // CJK Compatibility Forms, Small Form Variants
  [0xff00, 0xff60], // Fullwidth forms (F)
  [0xff61, 0xffdc], // Halfwidth Katakana / Hangul (H)
  [0xffe0, 0xffe6], // Fullwidth signs (F)
  [0x16fe0, 0x18dff], // Ideographic symbols, Tangut, Khitan
  [0x1aff0, 0x1b2ff], // Kana Extended / Supplement, Small Kana, Nushu
  [0x20000, 0x3fffd], // CJK Extensions B and later (planes 2 and 3)
];

const isIvs = (cp: number) => cp >= 0xe0100 && cp <= 0xe01ef;
// Non-emoji standardized variation selectors (U+FE00..U+FE0E; U+FE0F is the emoji presentation selector).
const isSvs = (cp: number) => cp >= 0xfe00 && cp <= 0xfe0e;

export function isCjkCodePoint(cp: number): boolean {
  const ch = String.fromCodePoint(cp);
  if (HANGUL.test(ch)) return true;
  if (EMOJI_PRESENTATION.test(ch)) return false;
  for (const [lo, hi] of CJK_RANGES) if (cp >= lo && cp <= hi) return true;
  return false;
}

/** Character class of one side of a delimiter run. `none` is the start/end of the inline content. */
export type FlankClass = "none" | "space" | "cjk" | "cjkPunct" | "punct" | "ivs" | "other";

export function classifyCodePoint(cp: number | undefined): FlankClass {
  if (cp === undefined) return "none";
  if (isIvs(cp)) return "ivs";
  const ch = String.fromCodePoint(cp);
  if (WHITESPACE.test(ch)) return "space";
  const cjk = isCjkCodePoint(cp);
  if (PUNCTUATION.test(ch)) return cjk ? "cjkPunct" : "punct";
  return cjk ? "cjk" : "other";
}

/** Whether a `*` or `_` run between `before` and `after` can open / close emphasis. */
export function cjkFriendlyFlanking(before: FlankClass, after: FlankClass, underscore: boolean): { canOpen: boolean; canClose: boolean } {
  const sBefore = before === "none" || before === "space";
  const sAfter = after === "none" || after === "space";
  const pBefore = before === "punct" || before === "cjkPunct";
  const pAfter = after === "punct" || after === "cjkPunct";
  const cjkBefore = before === "cjk" || before === "cjkPunct" || before === "ivs";
  const cjkAfter = after === "cjk" || after === "cjkPunct";
  const leftFlanking = !sAfter && (after !== "punct" || sBefore || pBefore || cjkBefore);
  const rightFlanking = !sBefore && (before !== "punct" || sAfter || pAfter || cjkAfter);
  const canOpen = leftFlanking && (!underscore || !rightFlanking || pBefore);
  const canClose = rightFlanking && (!underscore || !leftFlanking || pAfter);
  return { canOpen, canClose };
}

function codePointBefore(cx: InlineContext, pos: number): { cp: number | undefined; at: number } {
  if (pos <= cx.offset) return { cp: undefined, at: pos };
  const lo = cx.char(pos - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && pos - 2 >= cx.offset) {
    const hi = cx.char(pos - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return { cp: (hi - 0xd800) * 0x400 + (lo - 0xdc00) + 0x10000, at: pos - 2 };
  }
  return lo < 0 ? { cp: undefined, at: pos } : { cp: lo, at: pos - 1 };
}

function codePointAt(cx: InlineContext, pos: number): number | undefined {
  if (pos >= cx.end) return undefined;
  const hi = cx.char(pos);
  if (hi < 0) return undefined;
  if (hi >= 0xd800 && hi <= 0xdbff && pos + 1 < cx.end) {
    const lo = cx.char(pos + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return (hi - 0xd800) * 0x400 + (lo - 0xdc00) + 0x10000;
  }
  return hi;
}

/** The class of the character before a run, looking through a standardized variation selector (a CJK base + U+FE00). */
function classBefore(cx: InlineContext, pos: number): FlankClass {
  const { cp, at } = codePointBefore(cx, pos);
  if (cp !== undefined && isSvs(cp)) {
    const base = codePointBefore(cx, at).cp;
    // A selector on a CJK base keeps the CJK sequence. Otherwise use the selector itself (unspecified).
    if (base !== undefined && isCjkCodePoint(base)) return classifyCodePoint(base);
  }
  return classifyCodePoint(cp);
}

// resolveMarkers only treats lezer's private Emphasis delimiter type as emphasis, so we let the
// built-in parser add the run and then rewrite its open/close bits. This depends on @lezer/markdown
// internals. The version is fixed and cjk-emphasis.test.ts covers it.
type InlineParse = (cx: InlineContext, next: number, pos: number) => number;
const internals = baseParser as unknown as { inlineParsers: Array<InlineParse | undefined>; inlineNames: string[] };
const builtinEmphasis = internals.inlineParsers[internals.inlineNames.indexOf("Emphasis")];
if (!builtinEmphasis) throw new Error("cjk-emphasis-ext: @lezer/markdown has no built-in Emphasis parser");

type DelimiterPart = { from: number; to: number; side: number };

export const cjkFriendlyEmphasisExtension: MarkdownConfig = {
  parseInline: [
    {
      // Same name as the built-in parser: lezer replaces it in place (same precedence slot).
      name: "Emphasis",
      parse(cx, next, start) {
        const end = builtinEmphasis!(cx, next, start);
        if (end < 0) return end;
        const parts = (cx as unknown as { parts: Array<DelimiterPart | null> }).parts;
        const run = parts[parts.length - 1];
        if (!run || run.from !== start || run.to !== end || typeof run.side !== "number") return end;
        const { canOpen, canClose } = cjkFriendlyFlanking(classBefore(cx, start), classifyCodePoint(codePointAt(cx, end)), next === 95);
        run.side = (canOpen ? 1 : 0) | (canClose ? 2 : 0);
        return end;
      },
    },
  ],
};
