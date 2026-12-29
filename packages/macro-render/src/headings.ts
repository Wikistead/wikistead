import { resolveDirectiveRanges, type ResolvedDirective } from "./directive-parser.js";
import { mdParser } from "./render.js";

// Heading slugs and section extraction, shared by the editor and the server so both agree on
// anchors and section boundaries.

// Where the numbering of a repeated heading goes on. The numbers below it are in `seen` already.
const nextNumber = new WeakMap<Set<string>, Map<string, number>>();

// GitHub-style slug. Unicode letters and digits are kept (like github-slugger), and repeats get a
// `-2`, `-3`… suffix via `seen`.
export function slugify(text: string, seen: Set<string>): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "section";
  let counts = nextNumber.get(seen);
  if (!counts) nextNumber.set(seen, counts = new Map());
  let slug = base;
  let n = counts.get(base) ?? 2;
  while (seen.has(slug)) slug = `${base}-${n++}`;
  counts.set(base, n);
  seen.add(slug);
  return slug;
}

export interface MdHeading {
  level: number; // 1..6
  text: string; // without the `#` markers
  slug: string;
  from: number; // start of the heading line
  to: number; // end of the ATXHeading node
}

// The text of a heading's source, without its `#` markers. Shared with the editor's extractHeadings().
export function headingText(raw: string): string {
  const title = raw.replace(/^\s*#{1,6}\s*/, "").trimEnd();
  // Closing `#`s count only after a space.
  let end = title.length;
  while (title[end - 1] === "#") end--;
  const text = title.slice(0, end).trimEnd();
  return (text.length < end ? text : title).trimStart();
}

// Headings inside code fences are ignored, while headings inside `:::` directive bodies count.
export function extractHeadingsFromMarkdown(md: string): MdHeading[] {
  const out: MdHeading[] = [];
  const seen = new Set<string>();
  const tree = mdParser.parse(md);
  tree.iterate({
    enter: (node) => {
      const m = /^ATXHeading([1-6])$/.exec(node.name);
      if (!m) return;
      const level = Number(m[1]);
      const text = headingText(md.slice(node.from, node.to));
      const lineStart = md.lastIndexOf("\n", node.from - 1) + 1;
      out.push({ level, text, slug: slugify(text || `heading-${out.length + 1}`, seen), from: lineStart, to: node.to });
    },
  });
  return out;
}

// The section for `slug`: its heading line up to the next heading of the same or higher level.
// Returns null for an unknown slug. Callers show the same placeholder as for a denied page, so
// the response does not reveal which sections exist.
export function sliceSectionBySlug(md: string, slug: string): string | null {
  const heads = extractHeadingsFromMarkdown(md);
  const idx = heads.findIndex((h) => h.slug === slug);
  if (idx === -1) return null;
  const level = heads[idx]!.level;
  let end = md.length;
  for (let j = idx + 1; j < heads.length; j++) {
    if (heads[j]!.level <= level) { end = heads[j]!.from; break; }
  }
  return md.slice(heads[idx]!.from, end).trimEnd();
}

// `resolveDirectiveRanges` reads lines, so a `:::` shown inside a code block looks like a fence to it.
// Blank the code out first, character for character, so every offset still points at the same place in `md`.
export function maskCodeBlocks(md: string): string {
  return maskNodes(md, ["FencedCode", "CodeBlock"]);
}

// The same, with code spans blanked as well: for rewrites that must leave all code as written.
export function maskCode(md: string): string {
  return maskNodes(md, ["FencedCode", "CodeBlock", "InlineCode"]);
}

function maskNodes(md: string, names: readonly string[]): string {
  let out = "";
  let at = 0;
  mdParser.parse(md).iterate({
    enter: (node) => {
      if (!names.includes(node.name)) return;
      out += md.slice(at, node.from) + md.slice(node.from, node.to).replace(/[^\n]/g, " ");
      at = node.to;
      return false;
    },
  });
  return out + md.slice(at);
}

export interface MdSection { heading: MdHeading; from: number; to: number }

// Sections whose heading matches `title` (whitespace-normalised, case-insensitive). A section stays
// inside the `:::` container holding its heading, so a slice never cuts a directive in half.
export function findSectionsByTitle(md: string, title: string): MdSection[] {
  const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
  const target = norm(title);
  if (!target) return [];
  const heads = extractHeadingsFromMarkdown(md);
  if (!heads.some((h) => norm(h.text) === target)) return [];
  const containers = headingContainers(md, heads);
  const out: MdSection[] = [];
  // From the end: the nearest heading of each level that was seen in each container.
  const nearest = new Map<ResolvedDirective | undefined, number[]>();
  for (let i = heads.length - 1; i >= 0; i--) {
    const heading = heads[i]!;
    const container = containers[i];
    let after = nearest.get(container);
    if (!after) nearest.set(container, after = Array<number>(7).fill(md.length));
    const next = Math.min(...after.slice(1, heading.level + 1));
    if (norm(heading.text) === target) out.push({ heading, from: heading.from, to: Math.min(next, container?.bodyTo ?? md.length) });
    after[heading.level] = heading.from;
  }
  return out.reverse();
}

/** The innermost `:::` block around each heading, undefined for one outside of any. `heads` are in document order. */
export function headingContainers(md: string, heads: readonly MdHeading[]): (ResolvedDirective | undefined)[] {
  const directives = resolveDirectiveRanges(maskCodeBlocks(md));
  const open: ResolvedDirective[] = [];
  let next = 0;
  const closeBefore = (at: number) => { while (open.length && open[open.length - 1]!.bodyTo <= at) open.pop(); };
  return heads.map(({ from: at }) => {
    for (; next < directives.length && directives[next]!.bodyFrom <= at; next++) {
      closeBefore(directives[next]!.from);
      open.push(directives[next]!);
    }
    closeBefore(at);
    return open[open.length - 1];
  });
}

// The block carrying a trailing ` ^id` marker (Obsidian block refs), with the marker removed. A
// list item resolves to the whole item. The first match wins. Unknown or invalid ids return null,
// handled like an unknown section.
const BLOCK_REF_PARENTS = new Set(["Document", "BulletList", "OrderedList"]);
const BLOCK_REF_NODES = new Set(["Paragraph", "ListItem", "FencedCode", "CodeBlock", "Blockquote", "Table", "HTMLBlock"]);
export function sliceBlockByAnchor(md: string, id: string): string | null {
  if (!/^[a-z0-9-]{3,24}$/.test(id)) return null;
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const markerRe = new RegExp(`[ \\t]\\^${esc}(?![\\w-])`);
  const m = markerRe.exec(md);
  if (!m) return null;
  const markerPos = m.index; // the whitespace just before `^`
  const tree = mdParser.parse(md);
  let best: { from: number; to: number } | null = null;
  const parents: string[] = [];
  tree.iterate({
    leave: () => { parents.pop(); },
    enter: (node) => {
      const parent = parents[parents.length - 1] ?? "";
      parents.push(node.name);
      if (!BLOCK_REF_NODES.has(node.name) || !BLOCK_REF_PARENTS.has(parent)) return;
      if (node.from <= markerPos && node.to >= markerPos) {
        if (!best || node.to - node.from < best.to - best.from) best = { from: node.from, to: node.to };
      }
    },
  });
  if (!best) return null;
  return md.slice((best as { from: number; to: number }).from, (best as { from: number; to: number }).to).replace(markerRe, "").trimEnd();
}
