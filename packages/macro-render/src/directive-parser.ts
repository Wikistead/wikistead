import type { BlockContext, MarkdownConfig } from "@lezer/markdown";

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
// whatever its colon count (as in Pandoc fenced divs and remark-directive). lezer's composite
// handling only knows each block's own colon count and can close an outer directive early, so
// callers that need correct ranges use this instead.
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

export const directiveExtension: MarkdownConfig = {
  defineNodes: [
    {
      name: "Directive",
      block: true,
      composite(cx, line, value) {
        const text = line.text.slice(line.pos);
        if (isDirectiveClose(text, value)) {
          line.addMarker(cx.elt("DirectiveMark", cx.lineStart + line.pos, cx.lineStart + line.text.length));
          line.moveBase(line.text.length);
          return false;
        }
        return true;
      },
    },
    { name: "DirectiveMark" },
  ],
  parseBlock: [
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
