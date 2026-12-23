import { syntaxTree } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import { findFenceMacro, findDirectiveMacro, type FenceMacro, type DirectiveMacro } from "./registry";
import { parseDirectiveOpen, resolveDirectiveRanges, type ResolvedDirective } from "./directive-parser";
import { parsePipe, parseHtml, type Grid } from "./table-model";

// Fenced-code and directive lookup shared by live preview and folding. No DOM.

// ```mermaid -> "mermaid". Null for no lang.
export function fenceLang(firstLineText: string): string | null {
  const m = /^\s*(?:`{3,}|~{3,})\s*([A-Za-z0-9_+-]+)/.exec(firstLineText);
  return m ? m[1]! : null;
}

// Body lines, fences excluded.
export function fenceBody(doc: Text, from: number, to: number): string {
  const first = doc.lineAt(from).number;
  const last = doc.lineAt(Math.min(to, doc.length)).number;
  const out: string[] = [];
  for (let n = first; n <= last; n++) {
    const t = doc.line(n).text;
    const s = t.trimStart();
    if (s.startsWith("```") || s.startsWith("~~~")) continue; // fence lines
    out.push(t);
  }
  return out.join("\n");
}

function resolveFence(state: EditorState, pos: number, side: -1 | 1) {
  let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null =
    syntaxTree(state).resolveInner(pos, side);
  while (node && node.name !== "FencedCode") node = node.parent;
  return node;
}

// A fence nested in a directive isn't a FencedCode node (directive bodies aren't reparsed), so scan
// text to the matching close (same marker, at least as long) or end of doc.
function resolveFenceByText(doc: Text, pos: number): { from: number; to: number } | null {
  const openLine = doc.lineAt(pos);
  const m = /^(\s*)(`{3,}|~{3,})/.exec(openLine.text);
  if (!m) return null; // not a fence-open line
  const marker = m[2]![0]!; // "`" or "~"
  const minLen = m[2]!.length;
  const closeRe = new RegExp(`^\\s*\\${marker}{${minLen},}\\s*$`); // bare closing fence, at least as long
  for (let n = openLine.number + 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (closeRe.test(line.text)) return { from: openLine.from, to: line.to };
  }
  return { from: openLine.from, to: doc.length }; // unterminated
}

export interface MacroFence {
  readonly from: number; // whole-block range
  readonly to: number;
  readonly lang: string;
  readonly macro: FenceMacro;
  readonly body: string;
}

// The macro fence covering `pos`, or null.
export function macroFenceAt(state: EditorState, pos: number): MacroFence | null {
  // Both sides: posAtDOM can yield the block's far edge (FencedCode.to), which side +1 misses.
  const node = resolveFence(state, pos, 1) ?? resolveFence(state, pos, -1);
  const doc = state.doc;
  // Text scan for directive-nested fences.
  const range = node
    ? { from: doc.lineAt(node.from).from, to: doc.lineAt(Math.max(node.from, Math.min(node.to, doc.length) - 1)).to }
    : resolveFenceByText(doc, pos);
  if (!range) return null;
  const lang = fenceLang(doc.lineAt(range.from).text);
  if (!lang) return null;
  const macro = findFenceMacro(lang);
  if (!macro) return null;
  return { from: range.from, to: range.to, lang, macro, body: fenceBody(doc, range.from, range.to) };
}

export interface MacroDirective {
  readonly from: number; // whole-block range
  readonly to: number;
  readonly name: string;
  readonly macro: DirectiveMacro;
  readonly body: string; // lines between the fences
}

// null if the name is not a registered macro.
function nodeToDirective(state: EditorState, node: { from: number; to: number }): MacroDirective | null {
  const doc = state.doc;
  const open = parseDirectiveOpen(doc.lineAt(node.from).text);
  if (!open) return null;
  const macro = findDirectiveMacro(open.name);
  if (!macro) return null;
  const from = doc.lineAt(node.from).from;
  const lastLine = doc.lineAt(Math.max(node.from, Math.min(node.to, doc.length) - 1));
  const firstLine = doc.lineAt(node.from);
  const parts: string[] = []; // lines between the fences
  for (let n = firstLine.number + 1; n < lastLine.number; n++) parts.push(doc.line(n).text);
  return { from, to: lastLine.to, name: open.name, macro, body: parts.join("\n") };
}

// From `resolveDirectiveRanges` (Pandoc semantics), because lezer closes `:::tabs` early at an
// inner `::::columns` close. Memoised per `Text`.
const rdCache = new WeakMap<Text, ResolvedDirective[]>();
function resolvedFor(doc: Text): ResolvedDirective[] {
  let r = rdCache.get(doc);
  if (!r) { r = resolveDirectiveRanges(doc.toString()); rdCache.set(doc, r); }
  return r;
}
// Outermost first.
function directivesAt(doc: Text, pos: number): ResolvedDirective[] {
  return resolvedFor(doc).filter((d) => d.from <= pos && pos <= d.to).sort((a, b) => a.depth - b.depth);
}

export function directiveMacroAt(state: EditorState, pos: number): MacroDirective | null {
  const chain = directivesAt(state.doc, pos);
  if (chain.length === 0) return null;
  return nodeToDirective(state, chain[chain.length - 1]!); // innermost
}

// Registered directive macros containing `pos`, outermost first, for innermost-wins reveal.
export function directiveChainAt(state: EditorState, pos: number): MacroDirective[] {
  return directivesAt(state.doc, pos)
    .map((d) => nodeToDirective(state, d))
    .filter((d): d is MacroDirective => d !== null);
}

export interface TableBlock {
  readonly from: number;
  readonly to: number;
  readonly tier: "pipe" | "html"; // GFM pipes vs :::table HTML
  readonly grid: Grid;
}

// The pipe table or :::table covering `pos`, as a grid.
export function tableBlockAt(state: EditorState, pos: number): TableBlock | null {
  const dir = directiveMacroAt(state, pos);
  if (dir && dir.name === "table") return { from: dir.from, to: dir.to, tier: "html", grid: parseHtml(dir.body) };
  let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, 1);
  while (node && node.name !== "Table") node = node.parent;
  if (!node) {
    node = syntaxTree(state).resolveInner(pos, -1);
    while (node && node.name !== "Table") node = node.parent;
  }
  if (!node) return null;
  const doc = state.doc;
  const from = doc.lineAt(node.from).from;
  // Lezer's `Table` can absorb following paragraph lines, so clip to the run of pipe-bearing lines.
  const startLine = doc.lineAt(node.from).number;
  const nodeEndLine = doc.lineAt(Math.max(node.from, Math.min(node.to, doc.length) - 1)).number;
  let endLine = startLine;
  for (let n = startLine; n <= nodeEndLine; n++) {
    if (doc.line(n).text.includes("|")) endLine = n;
    else break;
  }
  const to = doc.line(endLine).to;
  return { from, to, tier: "pipe", grid: parsePipe(doc.sliceString(from, to)) };
}
