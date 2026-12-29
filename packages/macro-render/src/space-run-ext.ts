import type { MarkdownConfig } from "@lezer/markdown";

// Takes a run of spaces at once: a hard break when a line break follows two or more of them, plain text
// otherwise. The tree is the one the parser's own rule gives.
export const spaceRunExtension: MarkdownConfig = {
  parseInline: [{
    // The name of the built-in rule, which it replaces in place.
    name: "HardBreak",
    parse(cx, next, start) {
      if (next === 92 /* \ */ && cx.char(start + 1) === 10 /* \n */) return cx.addElement(cx.elt("HardBreak", start, start + 2));
      if (next !== 32 /* space */) return -1;
      let end = start + 1;
      while (cx.char(end) === 32) end++;
      return cx.char(end) === 10 && end >= start + 2 ? cx.addElement(cx.elt("HardBreak", start, end + 1)) : end;
    },
  }],
};
