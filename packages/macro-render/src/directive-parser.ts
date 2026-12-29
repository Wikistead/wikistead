import type { BlockContext, Line, MarkdownConfig } from "@lezer/markdown";
import { builtinBlock } from "./builtin-rules.js";

// Minimal lezer extension for container directives:
//
//   :::name[label]{attrs}
//   ...markdown content...
//   :::
//
// It is a composite block, so the content between the fences is parsed as ordinary Markdown.
// Leaf and inline directives (::name, :name[…]) are not supported.

const COLON = 58; // ':'

// Parses `{key=val key2="v w"}`. Values are bare or double-quoted. Unknown keys are kept so they
// round-trip. Returns undefined when there are no attributes.
export function parseDirectiveAttrs(inner: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let any = false;
  // A match starts where a word starts. Inside one it would look for the `=` again from each letter.
  const re = /(?<![\w-])[\d-]*([A-Za-z_][\w-]*)=(?:"([^"]*)"|([^\s"{}]+))/g;
  for (let m = re.exec(inner); m; m = re.exec(inner)) {
    out[m[1]!] = m[2] ?? m[3] ?? "";
    any = true;
  }
  return any ? out : undefined;
}

export function serializeDirectiveAttrs(attrs: Record<string, string> | undefined): string {
  if (!attrs) return "";
  const parts = Object.entries(attrs).map(([k, v]) => (/^[^\s"{}]+$/.test(v) ? `${k}=${v}` : `${k}="${v.replace(/"/g, "")}"`));
  return parts.length ? `{${parts.join(" ")}}` : "";
}

// Opening fence: 3+ colons, a name, an optional [label] and {attrs}. Trailing text is tolerated
// rather than anchored with `$`: the whole line becomes a DirectiveMark, so a stray `]` in it is
// never handed to inline parsing (otherwise `:::callout[a]b]` would fall back to a paragraph).
export function parseDirectiveOpen(text: string): { colons: number; name: string; label?: string; attrs?: Record<string, string> } | null {
  const m = /^(:{3,})[ \t]*([A-Za-z][\w-]*)[ \t]*(?:\[([^\]]*)\])?[ \t]*(?:\{([^}]*)\})?/.exec(text);
  if (!m) return null;
  const out: { colons: number; name: string; label?: string; attrs?: Record<string, string> } = { colons: m[1]!.length, name: m[2]! };
  const label = m[3]?.trim();
  if (label) out.label = label;
  const attrs = m[4] != null ? parseDirectiveAttrs(m[4]) : undefined;
  if (attrs) out.attrs = attrs;
  return out;
}

// Closing fence: only colons (>= the opening count), nothing else.
export function isDirectiveClose(text: string, minColons: number): boolean {
  const m = /^(:{3,})[ \t]*$/.exec(text);
  return !!m && m[1]!.length >= minColons;
}

// Resolves `:::` nesting with a stack: a bare colon line closes the innermost open directive,
// whatever its colon count, as in Pandoc's fenced divs. (remark-directive and markdown-it-container want a
// longer fence around a nested directive.) The parser below follows the same rule but also takes indented
// fences and those in lists and quotes, so callers that need ranges use this.
//
// Directives open inside MAX_DIRECTIVE_DEPTH others are plain text, here and in the parser below: each
// level costs one more pass over the text it holds.
export const MAX_DIRECTIVE_DEPTH = 16;

export interface ResolvedDirective {
  from: number;      // offset of the opening fence line start
  to: number;        // offset of the END of the closing fence line (or text end if unclosed)
  bodyFrom: number;  // offset of the first body line (after the opening fence's newline)
  bodyTo: number;    // offset of the closing fence line start (or `to` if unclosed)
  colons: number;
  name: string;
  label?: string;
  attrs?: Record<string, string>;
  depth: number;     // nesting depth (0 = top-level)
  closed: boolean;   // false if the directive ran to EOF without a matching close fence
}

function isBareColonLine(text: string): boolean {
  return /^:{3,}[ \t]*$/.test(text);
}

export function resolveDirectiveRanges(text: string): ResolvedDirective[] {
  const out: ResolvedDirective[] = [];
  const stack: { from: number; bodyFrom: number; colons: number; name: string; label?: string; attrs?: Record<string, string>; depth: number }[] = [];
  const lines = text.split("\n");
  let offset = 0;
  let tooDeep = 0; // open lines that were passed over; each still takes its closing line
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    const bare = isBareColonLine(line);
    if (bare && tooDeep > 0) tooDeep--;
    else if (bare && stack.length > 0) {
      // Close the innermost open directive regardless of colon count.
      const top = stack.pop()!;
      out.push({ from: top.from, to: lineEnd, bodyFrom: top.bodyFrom, bodyTo: lineStart, colons: top.colons, name: top.name, label: top.label, attrs: top.attrs, depth: top.depth, closed: true });
    } else {
      const open = parseDirectiveOpen(line);
      if (open && stack.length >= MAX_DIRECTIVE_DEPTH) tooDeep++;
      else if (open) stack.push({ from: lineStart, bodyFrom: Math.min(lineEnd + 1, text.length), colons: open.colons, name: open.name, label: open.label, attrs: open.attrs, depth: stack.length });
    }
    offset = lineEnd + 1;
  }
  // Unclosed directives run to the end of the text.
  while (stack.length > 0) {
    const top = stack.pop()!;
    out.push({ from: top.from, to: text.length, bodyFrom: top.bodyFrom, bodyTo: text.length, colons: top.colons, name: top.name, label: top.label, attrs: top.attrs, depth: top.depth, closed: false });
  }
  // Document order (the stack pops innermost first).
  return out.sort((a, b) => a.from - b.from || b.to - a.to);
}

function atMaxDepth(cx: BlockContext): boolean {
  let open = 0;
  for (let depth = 0; depth < cx.depth; depth++) if (cx.parentType(depth).name === "Directive") open++;
  return open >= MAX_DIRECTIVE_DEPTH;
}

// The block of code or HTML being read. The resolver above reads its lines like any others, so a directive
// shown in it takes the next closing line. Only a comment keeps its lines to itself: ending one early would
// show the rest of it.
interface OpenLeaf { directives: number; commentEnd: string | null }
const openLeaf = new WeakMap<BlockContext, OpenLeaf>();

function closesInside(cx: BlockContext, line: Line): boolean {
  const leaf = openLeaf.get(cx);
  if (!leaf) return false;
  if (leaf.commentEnd) return true;
  if (line.pos > 0 || leaf.directives === 0) return false;
  leaf.directives--;
  return true;
}

function readLeafLine(cx: BlockContext, line: Line): void {
  const leaf = openLeaf.get(cx);
  if (!leaf) return;
  if (leaf.commentEnd && line.text.includes(leaf.commentEnd)) leaf.commentEnd = null;
  else if (!leaf.commentEnd && parseDirectiveOpen(line.text)) leaf.directives++;
}

/** What ends the comment that starts on this line, when it ends on a later one. */
function commentEnd(cx: BlockContext, line: Line): string | null {
  const text = line.text.slice(line.pos);
  const end = text.startsWith("<!--") ? "-->" : text.startsWith("<?") ? "?>" : null;
  if (!end || text.includes(end)) return null;
  return lastIn(cx, end) > cx.lineStart ? end : null;
}

// Where the document holds `text` last, looked up once for each parse.
const lastPlaces = new WeakMap<BlockContext, Map<string, number>>();
function lastIn(cx: BlockContext, text: string): number {
  let places = lastPlaces.get(cx);
  if (!places) lastPlaces.set(cx, places = new Map());
  let at = places.get(text);
  if (at === undefined) {
    const { input } = cx as BlockContext & { input: { length: number; read(from: number, to: number): string } };
    places.set(text, at = input.read(0, input.length).lastIndexOf(text));
  }
  return at;
}

function leafBlock(name: "FencedCode" | "HTMLBlock") {
  const builtin = builtinBlock(name);
  return {
    // The name of the built-in rule, which it replaces in place.
    name,
    parse(cx: BlockContext, line: Line): boolean | null {
      openLeaf.set(cx, { directives: 0, commentEnd: name === "HTMLBlock" ? commentEnd(cx, line) : null });
      try { return builtin(cx, line); } finally { openLeaf.delete(cx); }
    },
  };
}

export const directiveExtension: MarkdownConfig = {
  defineNodes: [
    {
      name: "Directive",
      block: true,
      composite(cx, line) {
        if (isBareColonLine(line.text.slice(line.pos))) {
          // The line closes the innermost directive, as in the resolver above. This is called from the
          // outside in, so leave it to a directive directly inside this one.
          const inner = (line as Line & { depth: number }).depth + 1;
          if (inner < cx.depth && cx.parentType(inner).name === "Directive") return true;
          if (closesInside(cx, line)) return true;
          line.addMarker(cx.elt("DirectiveMark", cx.lineStart + line.pos, cx.lineStart + line.text.length));
          line.moveBase(line.text.length);
          return false;
        }
        readLeafLine(cx, line);
        return true;
      },
    },
    { name: "DirectiveMark" },
  ],
  parseBlock: [
    leafBlock("FencedCode"),
    leafBlock("HTMLBlock"),
    {
      name: "Directive",
      before: "FencedCode",
      // An opening fence interrupts a paragraph, like FencedCode; otherwise `text\n:::table` is
      // read as one paragraph.
      endLeaf(cx, line) {
        return parseDirectiveOpen(line.text.slice(line.pos)) != null && !atMaxDepth(cx)
      },
      parse(cx, line) {
        const open = parseDirectiveOpen(line.text.slice(line.pos));
        if (!open || atMaxDepth(cx)) return false;
        const from = cx.lineStart + line.pos;
        cx.startComposite("Directive", line.pos, open.colons);
        cx.addElement(cx.elt("DirectiveMark", from, cx.lineStart + line.text.length));
        line.moveBase(line.text.length);
        return null;
      },
    },
  ],
};
