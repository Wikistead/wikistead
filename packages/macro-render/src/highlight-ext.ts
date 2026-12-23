import type { MarkdownConfig, DelimiterType } from "@lezer/markdown";

// `==text==` → <mark>, shared by the editor, the DOM renderer and the HTML renderer.
//
// Flanking follows markdown-it-mark (as in Obsidian and HackMD) where GFM strikethrough differs, so
// `word==**bold**==word` works: a delimiter can open unless followed by whitespace and close unless
// preceded by whitespace. `a == b` stays literal.

const HighlightDelim: DelimiterType = { resolve: "Highlight", mark: "HighlightMark" };

export const highlightExtension: MarkdownConfig = {
  defineNodes: [{ name: "Highlight" }, { name: "HighlightMark" }],
  parseInline: [
    {
      name: "Highlight",
      parse(cx, next, pos) {
        // Exactly two `=`. `===` is not a delimiter.
        if (next !== 61 || cx.char(pos + 1) !== 61 || cx.char(pos + 2) === 61) return -1;
        const sBefore = /\s|^$/.test(cx.slice(pos - 1, pos));
        const sAfter = /\s|^$/.test(cx.slice(pos + 2, pos + 3));
        return cx.addDelimiter(HighlightDelim, pos, pos + 2, !sAfter, !sBefore);
      },
      // Same ordering as Strikethrough.
      after: "Emphasis",
    },
  ],
};
