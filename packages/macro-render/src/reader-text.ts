import { mdParser, walkMarkdown, type MdSink } from "./md-visitor.js";
import { parseFrontmatterBlock } from "./frontmatter.js";
import { parseLayoutItems } from "./directives.js";

// The words a reader sees on the rendered page, as one line of plain text. It runs on the same tree walk
// as the renderers, so syntax the page does not show is not shown here either.

// Fences the page draws as pictures, so their source is not on screen.
const DRAWN_FENCES = new Set(["mermaid", "plantuml", "d2", "excalidraw"]);
// Directives whose body is a reference (a page id, a tag, a URL), not prose.
const REFERENCE_DIRECTIVES = new Set(["embed-page", "transclude", "embed-external", "embed", "children", "tagged", "toc"]);
// Nodes the page does not draw as text: comments, and images that are not attachments.
const UNSEEN_NODES = new Set(["Comment", "CommentBlock", "ProcessingInstruction", "ProcessingInstructionBlock", "Image"]);

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const HTML_TAG = /<\/?[a-z][^>]*>/gi;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function withoutUnseen(src: string): string {
  const ranges: [number, number][] = [];
  mdParser.parse(src).iterate({
    enter: (n) => {
      if (!UNSEEN_NODES.has(n.name)) return true;
      ranges.push([n.from, n.to]);
      return false;
    },
  });
  let out = "", at = 0;
  for (const [from, to] of ranges) { out += src.slice(at, from) + " "; at = to; }
  return out + src.slice(at);
}

// Past the last `>` there is no tag, and looking for its end from every `<` would take the square of the length.
function withoutTags(html: string): string {
  const end = html.lastIndexOf(">") + 1;
  return html.slice(0, end).replace(HTML_TAG, " ") + html.slice(end);
}

function collect(src: string, out: string[], topLevel: boolean): void {
  const gap = () => { out.push(" "); };
  const sink: MdSink = {
    open: () => {},
    close: (role) => { if (role !== "em" && role !== "strong" && role !== "s" && role !== "mark" && role !== "link" && role !== "mention") gap(); },
    text: (s) => { out.push(s); },
    leaf: (role, data) => {
      if (role === "inlineCode") out.push(data?.text ?? "");
      else if (role === "literalBlock") { out.push(data?.text?.replace(HTML_COMMENT, " ") ?? ""); gap(); }
      else if (role === "math") out.push(data?.tex ?? "");
      else if (role !== "footnoteRef" && role !== "footnoteBack") gap();
    },
    blockGap: gap,
    attachmentImage: () => true,
    fence: ({ info, body }) => {
      if (!DRAWN_FENCES.has(info?.trim().split(/\s+/)[0] ?? "")) out.push(body);
      gap();
    },
    directive: ({ name, label, body }) => {
      if (name && REFERENCE_DIRECTIVES.has(name)) return;
      if (label) { out.push(label); gap(); }
      if (name === "table") {
        out.push(decodeEntities(withoutTags(body.replace(HTML_COMMENT, " "))));
      } else if (name === "columns" || name === "tabs") {
        for (const item of parseLayoutItems(body, name === "tabs" ? "tab" : "column")) {
          if (item.label) { out.push(item.label); gap(); }
          collect(item.content, out, false);
          gap();
        }
      } else {
        collect(body, out, false);
      }
      gap();
    },
  };
  walkMarkdown(withoutUnseen(src), sink, { topLevel });
}

export function readerText(markdown: string): string {
  const front = parseFrontmatterBlock(markdown);
  const out: string[] = [];
  collect(front ? markdown.slice(front.to) : markdown, out, true);
  return out.join("").replace(/\s+/g, " ").trim();
}

const SNIPPET_LEAD = 40;
const SNIPPET_LENGTH = 160;

// An excerpt of the reader's text around the first term found in it, or its start when none is.
export function readerSnippet(markdown: string, terms: readonly string[]): string {
  const text = readerText(markdown);
  const lower = text.toLowerCase();
  let hit = -1;
  for (const term of terms) {
    const t = term.trim().toLowerCase();
    if (!t) continue;
    hit = lower.indexOf(t);
    if (hit >= 0) break;
  }
  let from = Math.max(0, hit - SNIPPET_LEAD);
  // Start on a word when the text has spaces nearby; CJK text has none and starts where it is.
  if (from > 0) {
    const space = text.indexOf(" ", from);
    if (space >= 0 && space < hit) from = space + 1;
  }
  let to = Math.min(text.length, from + SNIPPET_LENGTH);
  if (to < text.length) {
    const space = text.lastIndexOf(" ", to);
    if (space > from + SNIPPET_LENGTH / 2) to = space;
  }
  // Never cut a surrogate pair in half.
  const low = (i: number) => i > 0 && i < text.length && (text.charCodeAt(i) & 0xfc00) === 0xdc00;
  if (low(from)) from--;
  if (low(to)) to--;
  const cut = text.slice(from, to).trim();
  return `${from > 0 ? "…" : ""}${cut}${to < text.length ? "…" : ""}`;
}
