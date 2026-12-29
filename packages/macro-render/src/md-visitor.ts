import { parser, Strikethrough, Table, TaskList } from "@lezer/markdown";
import { MAX_DIRECTIVE_DEPTH, directiveExtension, parseDirectiveOpen, resolveDirectiveRanges, type ResolvedDirective } from "./directive-parser.js";
import { highlightExtension } from "./highlight-ext.js";
import { cjkFriendlyEmphasisExtension } from "./cjk-emphasis-ext.js";
import { footnoteExtension } from "./footnote-ext.js";
import { safeHref } from "./url-safety.js";
import { findMathSpans, lastRangeFrom } from "./math.js";
import { HEADINGS, footnoteRefLabel } from "./md-nodes.js";
import { unendedHtmlExtension } from "./unended-html-ext.js";
import { linkEndExtension } from "./link-end-ext.js";
import { linkReferenceExtension } from "./link-reference-ext.js";
import { quoteMarksExtension } from "./quote-marks-ext.js";
import { markerLimitExtension, withStepLimit } from "./marker-limit-ext.js";
import { nestingLimitExtension } from "./nesting-limit-ext.js";
import { spaceRunExtension } from "./space-run-ext.js";

// Shared markdown tree walk for the DOM renderer (apps/web md-render.ts) and the HTML renderer
// (render.ts). The walker never builds markup. It only calls the sink's open/close/text/leaf hooks,
// and `text` is always inert (textContent or escaped). Per-sink differences such as macro dispatch
// live behind the `fence` / `directive` hooks.

export const mdParser = parser.configure([directiveExtension, Strikethrough, Table, TaskList, highlightExtension, footnoteExtension, cjkFriendlyEmphasisExtension, spaceRunExtension, unendedHtmlExtension, linkEndExtension, linkReferenceExtension, quoteMarksExtension, markerLimitExtension, nestingLimitExtension]);
const parseText = mdParser.parse.bind(mdParser);
mdParser.parse = (input, ...rest) => withStepLimit(input.length, () => parseText(input, ...rest));
export type MdNode = ReturnType<typeof mdParser.parse>["topNode"];

// A body mention is a link to exactly `/members/<uuid>`: no query, fragment or trailing slash.
// Anything else under /members is an ordinary link.
const MEMBER_MENTION_HREF = /^\/members\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export function memberMentionId(href: string): string | null {
  const m = MEMBER_MENTION_HREF.exec(href.trim());
  return m ? m[1]!.toLowerCase() : null;
}

// Container roles are emitted via open/close and leaf roles via leaf().
export type MdOpenRole =
  | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
  | "p" | "blockquote" | "ul" | "ol" | "li"
  | "em" | "strong" | "s" | "mark"
  | "table" | "thead" | "tbody" | "tr" | "th" | "td"
  | "link" | "attachmentRef" | "mention"
  | "footnoteSection" | "footnoteList" | "footnoteItem";
export type MdLeafRole = "hr" | "br" | "inlineCode" | "literalBlock" | "footnoteRef" | "footnoteBack" | "taskMarker" | "math";
// Source of an inline element. `open` and `close` are the parts around its content, so a sink that
// lets the content change can still write the element back.
export interface MdInlineSource { raw: string; open: string; close: string }
export interface MdRoleData {
  href?: string | null;      // link (null = scheme-rejected → non-link)
  memberId?: string;         // mention
  n?: number | null;         // footnoteRef / footnoteItem / footnoteBack number
  checked?: boolean;         // taskMarker
  tex?: string;              // math
  display?: boolean;         // math: $$block$$ vs $inline$
  unreferenced?: boolean;    // footnoteItem
  text?: string;             // inlineCode / literalBlock
  source?: MdInlineSource;   // every inline element except br
}

export interface MdSink {
  open(role: MdOpenRole, data?: MdRoleData): void;
  close(role: MdOpenRole): void;
  text(s: string): void; // must stay inert (textContent / escaped)
  leaf(role: MdLeafRole, data?: MdRoleData): void;
  // A backslash escape, as the character it stands for. Without the hook it goes out as text.
  escape?(char: string, raw: string): void;
  // Called between two block-level siblings and before the footnote section.
  blockGap(): void;
  // `![alt](wks-attachment:<id>)`. Returns true if the sink drew it. Otherwise the source is emitted
  // as inert text.
  attachmentImage?(args: { id: string; alt: string; source: MdInlineSource }): boolean;
  fence(args: { blockName: "FencedCode" | "CodeBlock"; info: string | null; body: string; nodeFrom: number }): void;
  directive(args: {
    name: string | null; label: string | null; attrs: Record<string, string> | null; full: string; body: string;
    nodeFrom: number; bodyStartRel: number;
    // True when resolveDirectiveRanges matched this directive, so its range is authoritative.
    // False falls back to walking the lezer node's children.
    resolved: boolean;
    walkChildren: () => void;
  }): void;
  // Called right after `fence` / `directive` with the fence language or directive name, so a sink can
  // tag the element it just produced.
  stamp?(el: { kind: "fence" | "directive"; name: string | null }): void;
}

// Mark/structural nodes whose own text must not be emitted.
export const MARKS = new Set([
  "EmphasisMark", "CodeMark", "LinkMark", "HeaderMark", "QuoteMark", "ListMark",
  "DirectiveMark", "URL", "CodeInfo", "LinkTitle",
  "StrikethroughMark", "HighlightMark", "FootnoteDefMark",
]);

const INLINE_WRAP: Record<string, MdOpenRole> = { Emphasis: "em", StrongEmphasis: "strong", Strikethrough: "s", Highlight: "mark" };

export const txt = (src: string, n: MdNode): string => src.slice(n.from, n.to);

// The parser also takes `:::` that the ranges do not know, such as indented ones, so `:::` ranges come from
// resolveDirectiveRanges instead. Small per-source cache.
const rdCache = new Map<string, ResolvedDirective[]>();
export function resolvedFor(src: string): ResolvedDirective[] {
  let r = rdCache.get(src);
  if (!r) { r = resolveDirectiveRanges(src); if (rdCache.size > 64) rdCache.clear(); rdCache.set(src, r); }
  return r;
}
const byStart = new WeakMap<ResolvedDirective[], Map<number, ResolvedDirective>>();
function resolvedAt(src: string, from: number): ResolvedDirective | undefined {
  const all = resolvedFor(src);
  let starts = byStart.get(all);
  if (!starts) byStart.set(all, starts = new Map(all.map((d) => [d.from, d])));
  return starts.get(from);
}
function consumedEnd(node: MdNode, src: string): number {
  if (node.name !== "Directive") return node.to;
  const rd = resolvedAt(src, node.from);
  return rd ? rd.to : node.to;
}
export function directiveBody(full: string): string {
  const lines = full.split("\n").slice(1);
  if (lines.length && /^\s*:::+\s*$/.test(lines[lines.length - 1]!)) lines.pop();
  return lines.join("\n");
}
export function stripMarks(node: MdNode, src: string, mark: string): string {
  let out = "", pos = node.from;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.name === mark) { if (c.from > pos) out += src.slice(pos, c.from); pos = c.to; }
  }
  out += src.slice(pos, node.to);
  return out;
}

// Footnotes are numbered by first reference, and the first of duplicate definitions wins. Footnotes
// inside a `:::` directive are skipped and render literally in place.
export interface FootnoteData { numbers: Map<string, number>; defs: Map<string, MdNode>; order: string[]; unreferenced: string[] }
export function collectFootnotes(tree: MdNode, src: string): FootnoteData {
  const refOrder: string[] = [];
  const defs = new Map<string, MdNode>();
  const dirs = resolvedFor(src);
  const outermost = dirs.filter((d) => d.depth === 0);
  const insideMacro = (pos: number): boolean => pos < (outermost[lastRangeFrom(outermost, pos - 1)]?.to ?? 0);
  tree.cursor().iterate((n) => {
    if (n.name === "FootnoteRef") {
      if (insideMacro(n.from)) return;
      const label = footnoteRefLabel(src, n.from, n.to);
      if (label) refOrder.push(label);
    } else if (n.name === "FootnoteDef") {
      if (insideMacro(n.from)) return;
      const m = /^\[\^([^\]\s]+)\]:/.exec(src.slice(n.from, n.to));
      const label = m?.[1];
      if (label && !defs.has(label)) defs.set(label, n.node);
    }
  });
  const numbers = new Map<string, number>();
  const order: string[] = [];
  for (const label of refOrder) {
    if (defs.has(label) && !numbers.has(label)) { numbers.set(label, numbers.size + 1); order.push(label); }
  }
  const unreferenced = [...defs.keys()].filter((l) => !numbers.has(l));
  return { numbers, defs, order, unreferenced };
}

const atomSource = (raw: string): MdInlineSource => ({ raw, open: raw, close: "" });
// The content runs from the end of the first mark to the start of the last one (`]` for a link).
function wrapSource(src: string, node: MdNode): MdInlineSource {
  const first = node.firstChild;
  const last = node.name === "Link" ? node.getChildren("LinkMark").find((m) => txt(src, m) === "]") : node.lastChild;
  if (!first || !last || last.from < first.to) return atomSource(txt(src, node));
  return { raw: txt(src, node), open: src.slice(node.from, first.to), close: src.slice(last.from, node.to) };
}

// fnNumbers is null for nested bodies, which render footnotes literally.
interface WalkState {
  // Where `src` starts in the text the sink was given, when it is only a part of it.
  offset?: number;
  src: string; sink: MdSink; fnNumbers: Map<string, number> | null; pendingBr?: boolean;
  // Set inside a pipe table cell, where `<br>` is a line break. Collects the breaks found.
  breaks?: { from: number; to: number }[];
  // Set for cell text from walkCellMarkdown, where a newline is a line break.
  newlineBreaks?: boolean;
  // The emphasis around the text being drawn.
  inlineDepth?: number;
}

// Splits `$…$` / `$$…$$` out of prose as `math` leaves, so both sinks agree on the delimiter rules.
function emitProse(st: WalkState, s: string): void {
  const spans = findMathSpans(s);
  if (spans.length === 0) { emitTextLines(st, s); return }
  let at = 0;
  for (const m of spans) {
    if (m.from > at) emitTextLines(st, s.slice(at, m.from));
    st.sink.leaf("math", { tex: m.tex, display: m.display, source: atomSource(s.slice(m.from, m.to)) });
    at = m.to;
  }
  if (at < s.length) emitTextLines(st, s.slice(at));
}

// Soft breaks render as <br> (GFM `breaks: true`), matching what the editor shows. Leading
// whitespace on the continuation is dropped. In a quote it is the space after `>`.
function emitTextLines(st: WalkState, s: string): void {
  const lines = s.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (i > 0) { st.pendingBr = true; line = line.replace(/^[ \t]+/, ""); }
    if (line) { flushBr(st); st.sink.text(line); }
  });
}

// Emitted lazily so a block's trailing newline does not leave a dangling <br>.
function flushBr(st: WalkState): void {
  if (!st.pendingBr) return;
  st.pendingBr = false;
  st.sink.leaf("br");
}

// `keep` names a mark that is prose here, so its source is emitted. `to` cuts off a tail, such as a
// link's `](url "title")`.
function walkInlineChildren(st: WalkState, parent: MdNode, keep?: "LinkMark", to = parent.to): void {
  st.pendingBr = false; // a break never crosses a block boundary
  let pos = parent.from;
  let first = true; // trim the space after an opening mark ("# ", "- ", "> ")
  const pushText = (s: string) => {
    const v = first ? s.replace(/^[ \t]+/, "") : s;
    if (!v) return;
    emitTextLines(st, v);
    // After a newline the next run starts a new line, so trim it too (the space after `>` in a quote).
    first = /\r?\n[ \t]*$/.test(s);
    if (!first) first = false;
  };
  // Find math over the node's whole source. Searching per child would break up TeX, because the parser
  // splits text at every backslash `Escape`. Child nodes inside a span belong to the span.
  const literal: { from: number; to: number }[] = [];
  parent.cursor().iterate((n) => { if (n.name === "InlineCode" || n.name === "URL") literal.push({ from: n.from, to: n.to }); });
  const within = <T extends { from: number; to: number }>(ranges: T[], at: number): T | undefined => {
    const range = ranges[lastRangeFrom(ranges, at)];
    return range && at < range.to ? range : undefined;
  };
  const spans = findMathSpans(st.src.slice(parent.from, parent.to), (i) => !!within(literal, i + parent.from))
    .map((m) => ({ ...m, from: m.from + parent.from, to: m.to + parent.from }));
  const spanAt = (i: number) => within(spans, i);
  // Emit source[pos, end) as prose, breaking out any math span it crosses.
  const flushTo = (end: number) => {
    while (pos < end) {
      const here = spanAt(pos);
      if (here) {
        if (pos === here.from) { st.sink.leaf("math", { tex: here.tex, display: here.display, source: atomSource(st.src.slice(here.from, here.to)) }); first = false; }
        pos = Math.min(here.to, end);
        continue;
      }
      const next = spans[lastRangeFrom(spans, pos) + 1];
      const stop = next ? Math.min(next.from, end) : end;
      pushText(st.src.slice(pos, stop));
      pos = stop;
    }
  };
  for (let c = parent.firstChild; c; c = c.nextSibling) {
    if (c.from >= to) break;
    if (c.name === keep) continue; // a kept mark goes out with the prose around it
    if (c.from > pos) flushTo(c.from);
    if (spanAt(c.from)) { pos = Math.max(pos, c.to); continue }
    if (!MARKS.has(c.name)) { walkInlineNode(st, c); first = false; }
    pos = c.to;
  }
  if (pos < to) flushTo(to);
}

// Emphasis inside more emphasis than this is drawn as its source, as drawing it goes a few calls deeper each
// time.
export const MAX_EMPHASIS_DEPTH = 100;

function walkInlineNode(st: WalkState, node: MdNode): void {
  flushBr(st);
  const wrap = INLINE_WRAP[node.name];
  if (wrap) {
    const depth = st.inlineDepth ?? 0;
    if (depth >= MAX_EMPHASIS_DEPTH) { emitProse(st, txt(st.src, node)); return; }
    st.inlineDepth = depth + 1;
    st.sink.open(wrap, { source: wrapSource(st.src, node) });
    walkInlineChildren(st, node);
    st.sink.close(wrap);
    st.inlineDepth = depth;
    return;
  }
  switch (node.name) {
    case "FootnoteRef": {
      const n = st.fnNumbers?.get(footnoteRefLabel(st.src, node.from, node.to)) ?? null;
      st.sink.leaf("footnoteRef", { n, source: atomSource(txt(st.src, node)) });
      return;
    }
    case "InlineCode": st.sink.leaf("inlineCode", { text: stripMarks(node, st.src, "CodeMark"), source: wrapSource(st.src, node) }); return;
    case "Link": {
      // The parser calls any `[text]` a link, but without `(…)` it is literal text. Reference
      // definitions are not resolved, so `[text][ref]` is literal too.
      if (!node.getChildren("LinkMark").some((mark) => txt(st.src, mark) === "(")) {
        walkInlineChildren(st, node, "LinkMark");
        return;
      }
      const source = wrapSource(st.src, node);
      // Past the label, the spaces around the URL and title are not text.
      const labelEnd = node.getChildren("LinkMark").find((mark) => txt(st.src, mark) === "]")?.from;
      const urlNode = node.getChild("URL");
      const rawHref = urlNode ? txt(st.src, urlNode) : "";
      // `wks-attachment:` is an internal scheme and must never be emitted as an anchor.
      if (/^\s*wks-attachment:/i.test(rawHref)) {
        st.sink.open("attachmentRef", { source });
        st.sink.text("📎 ");
        walkInlineChildren(st, node, undefined, labelEnd);
        st.sink.close("attachmentRef");
        return;
      }
      // A `/members/<uuid>` link is a mention. Its target is member-only, so static surfaces render
      // the text without an href.
      const memberId = memberMentionId(rawHref);
      if (memberId) {
        st.sink.open("mention", { memberId, source });
        walkInlineChildren(st, node, undefined, labelEnd);
        st.sink.close("mention");
        return;
      }
      const href = safeHref(rawHref) || null;
      st.sink.open("link", { href, source });
      walkInlineChildren(st, node, undefined, labelEnd);
      st.sink.close("link");
      return;
    }
    case "TaskMarker": st.sink.leaf("taskMarker", { checked: /x/i.test(txt(st.src, node)) }); return;
    case "HardBreak":
      if (st.newlineBreaks && txt(st.src, node) !== "\n") { emitProse(st, txt(st.src, node)); return; } // a real CELL_BREAK character
      st.sink.leaf("br");
      return;
    case "HTMLTag":
      if (!st.breaks || !BR_TAG.test(txt(st.src, node))) { emitProse(st, txt(st.src, node)); return; }
      st.breaks.push({ from: node.from, to: node.to });
      st.sink.leaf("br");
      return;
    case "Image": {
      const ref = attachmentImageRef(st.src, node);
      if (ref && st.sink.attachmentImage?.({ ...ref, source: atomSource(txt(st.src, node)) })) return;
      emitProse(st, txt(st.src, node));
      return;
    }
    case "Escape": {
      const raw = txt(st.src, node);
      if (st.sink.escape) st.sink.escape(raw.slice(1), raw);
      else st.sink.text(raw.slice(1));
      return;
    }
    // Inline HTML and anything else is emitted as inert text.
    default: emitProse(st, txt(st.src, node));
  }
}

// Directives being drawn around the current text. A body is walked as a text of its own, so its parse
// does not show how deep it is.
let openDirectives = 0;

// The empty cells added so far to rows shorter than their header, in the page being drawn. There is a limit
// to them, as in cmark-gfm and markdown-it.
export const MAX_ADDED_CELLS = 65_536;
let addedCells = 0;

function walkBlock(st: WalkState, node: MdNode): number | void {
  const { sink, src } = st;
  const heading = HEADINGS[node.name] as MdOpenRole | undefined;
  if (heading) { sink.open(heading); walkInlineChildren(st, node); sink.close(heading); return; }
  switch (node.name) {
    // Top-level definitions go to the footnote section. In nested bodies they render literally.
    case "FootnoteDef": {
      if (st.fnNumbers == null) sink.leaf("literalBlock", { text: txt(src, node) });
      return;
    }
    case "Paragraph": sink.open("p"); walkInlineChildren(st, node); sink.close("p"); return;
    case "Blockquote": sink.open("blockquote"); walkBlockChildren(st, node); sink.close("blockquote"); return;
    case "BulletList": sink.open("ul"); walkBlockChildren(st, node); sink.close("ul"); return;
    case "OrderedList": sink.open("ol"); walkBlockChildren(st, node); sink.close("ol"); return;
    case "ListItem": sink.open("li"); walkBlockChildren(st, node); sink.close("li"); return;
    // A task item has no Paragraph child, so walk it as inline content.
    case "Task": walkInlineChildren(st, node); return;
    case "FencedCode": case "CodeBlock": {
      // Inside a list item or a quote the parser emits one CodeText per line, each past the container
      // prefix (the newlines ride along), so the body is all of them joined.
      const body = node.getChildren("CodeText").map((t) => txt(src, t)).join("");
      const info = node.name === "FencedCode" ? node.getChild("CodeInfo") : null;
      const lang = info ? txt(src, info).trim().split(/\s+/)[0] ?? null : null;
      sink.fence({ blockName: node.name, info: info ? txt(src, info) : null, body, nodeFrom: (st.offset ?? 0) + node.from });
      sink.stamp?.({ kind: "fence", name: lang });
      return;
    }
    case "HorizontalRule": sink.leaf("hr"); return;
    case "Table": {
      sink.open("table");
      const cellState: WalkState = { ...st, breaks: [] };
      let tbodyOpen = false;
      let width: number | null = null;
      for (let row = node.firstChild; row; row = row.nextSibling) {
        const isHeader = row.name === "TableHeader";
        if (!isHeader && row.name !== "TableRow") continue; // skip TableDelimiter
        if (isHeader) {
          if (tbodyOpen) { sink.close("tbody"); tbodyOpen = false; }
          sink.open("thead");
        } else if (!tbodyOpen) { sink.open("tbody"); tbodyOpen = true; }
        sink.open("tr");
        // lezer emits no TableCell for an empty cell, so slot cells by delimiter. Body rows are padded
        // or truncated to the header width, as in GFM.
        const slots = tableRowSlots(row);
        if (width === null) width = slots.length;
        const role: MdOpenRole = isHeader ? "th" : "td";
        let cells = width;
        if (slots.length < width) {
          addedCells += width - slots.length;
          if (addedCells > MAX_ADDED_CELLS) cells = slots.length;
        }
        for (let i = 0; i < cells; i++) {
          const cell = slots[i] ?? null;
          sink.open(role); if (cell) walkInlineChildren(cellState, cell); sink.close(role);
        }
        sink.close("tr");
        if (isHeader) sink.close("thead");
      }
      if (tbodyOpen) sink.close("tbody");
      sink.close("table");
      return;
    }
    case "Directive": {
      const rd = resolvedAt(src, node.from);
      const end = rd ? rd.to : node.to;
      const full = src.slice(node.from, end);
      if (openDirectives >= MAX_DIRECTIVE_DEPTH) { sink.leaf("literalBlock", { text: full }); return end; }
      const nl = full.indexOf("\n");
      const parsed = parseDirectiveOpen(nl === -1 ? full : full.slice(0, nl));
      openDirectives++;
      try {
        sink.directive({
          name: parsed?.name ?? null,
          label: parsed?.label ?? null,
          attrs: parsed?.attrs ?? null,
          full,
          body: directiveBody(full),
          nodeFrom: (st.offset ?? 0) + node.from,
          bodyStartRel: nl === -1 ? full.length : nl + 1,
          resolved: !!rd,
          walkChildren: () => walkDirectiveChildren(st, node, rd ? rd.bodyTo : node.to),
        });
      } finally { openDirectives--; }
      sink.stamp?.({ kind: "directive", name: parsed?.name ?? null });
      return end;
    }
    // Unknown blocks, including HTMLBlock, render as literal text.
    default: sink.leaf("literalBlock", { text: txt(src, node) });
  }
}

// The part of a block after `from`, where a directive ends. The parser can end the directive elsewhere, and
// then a block that began in it goes on after it.
function walkRest(st: WalkState, node: MdNode, from: number): void {
  const { sink, src } = st;
  if (node.to <= from || !src.slice(from, node.to).trim()) return;
  sink.blockGap();
  if (/^(?:BulletList|OrderedList|ListItem|Blockquote|Directive)$/.test(node.name)) {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.to <= from || MARKS.has(c.name)) continue;
      if (c.from < from) { walkRest(st, c, from); continue; }
      const list = c.name === "ListItem" ? (node.name === "OrderedList" ? "ol" : "ul") : null;
      if (list) sink.open(list);
      const consumed = walkBlock(st, c);
      if (list) sink.close(list);
      if (typeof consumed === "number") { walkRest(st, c, consumed); from = consumed; }
    }
  } else {
    walkSource(st, src.slice(from, node.to), from);
  }
}

/** Draws `source`, a part of the text that starts at `from`, as blocks of its own. */
function walkSource(st: WalkState, source: string, from: number): void {
  if (source.trim()) walkBlockChildren({ ...st, src: source, offset: (st.offset ?? 0) + from }, mdParser.parse(source).topNode);
}

function walkBlockChildren(st: WalkState, parent: MdNode): void {
  walkBlocks(st, parent.firstChild, (c) => c.nextSibling, Infinity);
}

// The children of a directive. Where the parser ended it before `bodyTo`, the blocks after it are its too.
function walkDirectiveChildren(st: WalkState, node: MdNode, bodyTo: number): void {
  const after = (c: MdNode): MdNode | null => c.nextSibling ?? (c.parent && after(c.parent));
  walkBlocks(st, node.firstChild, (c) => (c.to < bodyTo ? after(c) : null), bodyTo);
}

function walkBlocks(st: WalkState, first: MdNode | null, next: (c: MdNode) => MdNode | null, until: number): void {
  let skipUntil = -1; // siblings that belong to a directive's corrected range
  let emitted = false;
  for (let c = first; c && c.from < until; c = next(c)) {
    if (MARKS.has(c.name)) continue;
    if (c.from < skipUntil) { walkRest(st, c, skipUntil); continue; }
    if (emitted) st.sink.blockGap();
    let consumed: number | void = undefined;
    if (c.name === "Paragraph" && c.to > until) { st.sink.open("p"); walkInlineChildren(st, c, undefined, until); st.sink.close("p"); }
    // Its part after `until` is drawn after the directive.
    else if (c.to > until && c.name !== "Directive") walkSource(st, st.src.slice(c.from, until), c.from);
    else consumed = walkBlock(st, c);
    emitted = true;
    if (typeof consumed === "number" && consumed > skipUntil) skipUntil = consumed;
    if (typeof consumed === "number") walkRest(st, c, consumed);
  }
}

function emitFootnoteSection(st: WalkState, fn: FootnoteData): void {
  const { sink } = st;
  sink.open("footnoteSection");
  sink.leaf("hr");
  sink.open("footnoteList");
  const item = (n: number | null, def: MdNode, unreferenced: boolean) => {
    sink.open("footnoteItem", { n, unreferenced });
    walkInlineChildren(st, def);
    if (n != null) { sink.text(" "); sink.leaf("footnoteBack", { n }); }
    sink.close("footnoteItem");
  };
  for (const label of fn.order) { const def = fn.defs.get(label); if (def) item(fn.numbers.get(label)!, def, false); }
  for (const label of fn.unreferenced) item(null, fn.defs.get(label)!, true);
  sink.close("footnoteList");
  sink.close("footnoteSection");
}

// topLevel collects footnotes into an end-of-document section. Nested macro bodies pass false.
export function walkMarkdown(src: string, sink: MdSink, opts: { topLevel: boolean }): void {
  withStepLimit(src.length, () => drawMarkdown(src, sink, opts));
}

function drawMarkdown(src: string, sink: MdSink, opts: { topLevel: boolean }): void {
  const tree = mdParser.parse(src);
  if (openDirectives === 0) addedCells = 0;
  const fn = opts.topLevel ? collectFootnotes(tree.topNode, src) : null;
  const st: WalkState = { src, sink, fnNumbers: fn ? fn.numbers : null };
  walkBlockChildren(st, tree.topNode);
  if (fn && (fn.order.length > 0 || fn.unreferenced.length > 0)) {
    sink.blockGap();
    emitFootnoteSection(st, fn);
  }
}

// Walks the inline content of the first paragraph. Returns false if there is none.
export function walkInlineMarkdown(text: string, sink: MdSink): boolean {
  const tree = mdParser.parse(text);
  let para: MdNode | null = null;
  for (let c = tree.topNode.firstChild; c; c = c.nextSibling) { if (c.name === "Paragraph") { para = c; break; } }
  if (!para) return false;
  walkInlineChildren({ src: text, sink, fnNumbers: null }, para);
  return true;
}

const BR_TAG = /^<br\s*\/?>$/i;

// A pipe table cell holds one line, so its line breaks are `<br>` tags. Editors work on the cell's text
// instead, where a break is a newline. Cell text is inline only: `- x` and `# x` are plain text.
// Parsed with CELL_BREAK for each newline. It is punctuation, as `<` and `>` are, so emphasis beside a
// break resolves the same in both forms.
const CELL_BREAK = "\u2027";
const cellParser = mdParser.configure({
  remove: [
    "LinkReference", "IndentedCode", "FencedCode", "Blockquote", "HorizontalRule", "BulletList", "OrderedList",
    "ATXHeading", "HTMLBlock", "SetextHeading", "Directive", "Table", "TaskList", "FootnoteDef", "HardBreak",
  ],
  parseInline: [{
    name: "CellBreak",
    before: "Escape",
    parse: (cx, next, pos) => (next === CELL_BREAK.charCodeAt(0) ? cx.addElement(cx.elt("HardBreak", pos, pos + 1)) : -1),
  }],
});

function walkCell(text: string, st: WalkState): void {
  const para = cellParser.parse(text.replace(/\n/g, CELL_BREAK)).topNode.getChild("Paragraph");
  if (para) walkInlineChildren(st, para);
}

// Walks the text of one table cell. A newline is a line break; a `<br>` tag is literal.
export function walkCellMarkdown(text: string, sink: MdSink): void {
  walkCell(text, { src: text, sink, fnNumbers: null, newlineBreaks: true });
}

const IGNORE: MdSink = { open() {}, close() {}, text() {}, leaf() {}, blockGap() {}, fence() {}, directive() {} };

// A pipe cell's source to cell text: every `<br>` the renderers draw as a break becomes a newline.
export function pipeCellToText(source: string): string {
  if (!/<br/i.test(source)) return source;
  const breaks: { from: number; to: number }[] = [];
  walkCell(source, { src: source, sink: IGNORE, fnNumbers: null, newlineBreaks: true, breaks });
  let out = "", at = 0;
  for (const b of breaks) { out += source.slice(at, b.from) + "\n"; at = b.to; }
  return out + source.slice(at);
}

// Cell text to a pipe cell's source, or null when it would read back as something else, such as a
// newline inside a code span.
export function textToPipeCell(text: string): string | null {
  const source = text.replace(/\n/g, "<br>");
  return pipeCellToText(source) === text ? source : null;
}

// Cells by position: each `|` closes a slot, and a slot without a TableCell is empty. Leading and
// trailing pipes do not open a cell.
function tableRowSlots(row: MdNode): (MdNode | null)[] {
  const slots: (MdNode | null)[] = [];
  let current: MdNode | null = null;
  let first: MdNode | null = null;
  let last: MdNode | null = null;
  for (let kid = row.firstChild; kid; kid = kid.nextSibling) {
    if (kid.name !== "TableDelimiter" && kid.name !== "TableCell") continue;
    first ??= kid;
    last = kid;
    if (kid.name === "TableCell") current = kid;
    else { slots.push(current); current = null; }
  }
  slots.push(current);
  if (first?.name === "TableDelimiter") slots.shift();
  if (last?.name === "TableDelimiter") slots.pop();
  return slots;
}

// `![alt](wks-attachment:<id>[?query])` → id and alt, or null for any other image.
function attachmentImageRef(src: string, node: MdNode): { id: string; alt: string } | null {
  const url = node.getChild("URL");
  if (!url) return null;
  const m = /^\s*wks-attachment:([^?\s]+)/i.exec(txt(src, url));
  if (!m) return null;
  const close = node.getChildren("LinkMark").find((mark) => txt(src, mark) === "]");
  const alt = close ? src.slice(node.from + 2, close.from) : "";
  return { id: m[1]!, alt };
}
