import type { MarkdownConfig } from "@lezer/markdown";

// Footnote syntax: inline `[^label]` and a definition line `[^label]: body`. Numbering and
// collection happen in the renderers. Both parsers run before the link parsers but only match `[^`,
// so ordinary links are unaffected.
export const footnoteExtension: MarkdownConfig = {
  defineNodes: [
    { name: "FootnoteRef" },
    { name: "FootnoteDef", block: true },
    { name: "FootnoteDefMark" },
  ],
  parseInline: [
    {
      name: "FootnoteRef",
      parse(cx, next, pos) {
        if (next !== 91 /* [ */ || cx.char(pos + 1) !== 94 /* ^ */) return -1;
        let i = pos + 2;
        while (i < cx.end && cx.char(i) !== 93 /* ] */ && cx.char(i) !== 91 /* [ */) i++;
        if (i >= cx.end || cx.char(i) !== 93 || i === pos + 2) return -1;
        return cx.addElement(cx.elt("FootnoteRef", pos, i + 1));
      },
      before: "Link",
    },
  ],
  parseBlock: [
    {
      name: "FootnoteDef",
      // Single-line definitions only. The rest of the line is the body.
      parse(cx, line) {
        const rest = line.text.slice(line.pos);
        const m = /^\[\^([^\]\s]+)\]:[ \t]?/.exec(rest);
        if (!m) return false;
        const from = cx.lineStart + line.pos;
        const markTo = from + m[0].length;
        const to = cx.lineStart + line.text.length;
        const bodyChildren = markTo < to ? cx.parser.parseInline(line.text.slice(line.pos + m[0].length), markTo) : [];
        cx.addElement(cx.elt("FootnoteDef", from, to, [cx.elt("FootnoteDefMark", from, markTo), ...bodyChildren]));
        cx.nextLine();
        return true;
      },
      before: "LinkReference",
    },
  ],
};
