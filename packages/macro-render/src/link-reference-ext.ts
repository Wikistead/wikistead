import type { BlockContext, LeafBlock, LeafBlockParser, Line, MarkdownConfig } from "@lezer/markdown";
import { builtinLeaf } from "./builtin-rules.js";

// The parser's rule for `[label]: address "title"` reads the paragraph again for every line of it, so a title
// or a label without an end took time by the square of its length. This asks that rule only for lines that can
// change its answer.
const builtin = builtinLeaf("LinkReference");

// What the built-in rule has found so far, and where it goes on.
interface Builtin extends LeafBlockParser { stage: number; pos: number }
const FAILED = -1, LABEL = 0, ADDRESS_READ = 2;
const MAX_LABEL = 999;
const BACKSLASH = 92;
const CLOSES: Record<string, string> = { '"': '"', "'": "'", "(": ")" };

class LinkReference implements LeafBlockParser {
  private failed = false;
  /** What ends the title that is open, and whether the next character is escaped. */
  private closing = "";
  private escaped = false;
  constructor(private readonly rule: Builtin, leaf: LeafBlock) { this.look(leaf.content); }

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock): boolean {
    if (this.failed) return false;
    const text = `\n${(line as Line & { scrub(): string }).scrub()}`;
    if (this.closing && !this.closesIn(text, 0)) return false;
    if (this.rule.nextLine(cx, line, leaf)) return true;
    this.look(leaf.content + text);
    return false;
  }

  finish(cx: BlockContext, leaf: LeafBlock): boolean {
    return !this.failed && this.rule.finish(cx, leaf);
  }

  /** Decides from the text read so far whether more of it can still make a definition. */
  private look(text: string): void {
    const { stage, pos } = this.rule;
    if (stage === FAILED || (stage === LABEL && text.length > MAX_LABEL)) this.failed = true;
    this.closing = "";
    if (stage !== ADDRESS_READ) return;
    let at = pos;
    while (at < text.length && " \t\r\n".includes(text[at]!)) at++;
    if (at === text.length) return;
    if (at > pos) this.closing = CLOSES[text[at]!] ?? "";
    this.escaped = false;
    // With anything else after the address or after the title, it is a paragraph.
    if (!this.closing || this.closesIn(text, at + 1)) this.failed = true;
  }

  private closesIn(text: string, from: number): boolean {
    for (let i = from; i < text.length; i++) {
      if (this.escaped) this.escaped = false;
      else if (text[i] === this.closing) return true;
      else if (text.charCodeAt(i) === BACKSLASH) this.escaped = true;
    }
    return false;
  }
}

export const linkReferenceExtension: MarkdownConfig = {
  parseBlock: [{
    // The name of the built-in rule, which it replaces in place.
    name: "LinkReference",
    leaf(cx, leaf) {
      const rule = builtin(cx, leaf) as Builtin | null;
      return rule && new LinkReference(rule, leaf);
    },
  }],
};
