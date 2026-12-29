// The server parses text that anyone may have written, so the time must grow with its length and not with
// the square of it. Lengths are compared with each other, never with a clock limit.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Strikethrough, Table, TaskList, parser, type MarkdownParser } from "@lezer/markdown";
import * as macro from "@wikistead/macro-render";

const { mdParser } = macro;
const root = resolve(import.meta.dirname, "../../../..");

/** How much longer `run` takes for a text four times as long: about 4 when time grows with length, 16 with its square. */
function growth(run: (text: string) => unknown, text: (n: number) => string, n: number): number {
  const best = (s: string) => Math.min(...Array.from({ length: 5 }, () => { const t = performance.now(); run(s); return performance.now() - t; }));
  best(text(n));
  // Under a millisecond the clock and the rest of the machine count for more than the work.
  return best(text(n * 4)) / Math.max(best(text(n)), 1);
}

const READERS: Record<string, (text: string) => unknown> = {
  "the tree": (s) => mdParser.parse(s),
  headings: macro.extractHeadingsFromMarkdown,
  "a section": (s) => macro.sliceSectionBySlug(s, "word"),
  mentions: (s) => macro.extractMemberMentions(s),
  "plain text": macro.readerText,
  HTML: (s) => macro.renderMarkdownToHtml(s, macro.builtinMacroRegistry()),
  "notation warnings": macro.checkNotation,
  "sections by title": (s) => macro.findSectionsByTitle(s, "word"),
  "a marked block": (s) => macro.sliceBlockByAnchor(`${s}\n\nword ^abc`, "abc"),
};

const PATTERNS: Record<string, (n: number) => string> = {
  "spaces in a line": (n) => `<!-- c -->\n\n# word\n\na${" ".repeat(n)}b\n`,
  "spaces in a heading": (n) => `# word\n\n# a${" ".repeat(n)}b\n`,
  "headings with the same words": (n) => "# word\n".repeat(n / 7),
  "headings in directives": (n) => ":::note\n# word\n:::\n".repeat(n / 20),
  "lists in lists": (n) => `# word\n\n${"- ".repeat(n / 10)}a\n`,
  "directives that open in each other": (n) => `# word\n\n${":::note\na\n".repeat(n / 10)}`,
  "directives side by side": (n) => `# word\n\n${":::note\na\n:::\n".repeat(n / 10)}`,
};

describe("the time to read a text grows with its length", () => {
  for (const [pattern, text] of Object.entries(PATTERNS)) {
    it.each(Object.entries(READERS))(`${pattern}: %s`, (_name, run) => {
      expect(growth(run, text, 2_000)).toBeLessThan(9);
    }, 120_000);
  }
});

it("the time to split a tab's body grows with its length", () => {
  expect(growth((s) => macro.parseLayoutItems(s, "tab"), (n) => `:::tab\na${"\n".repeat(n)}b\n:::`, 10_000)).toBeLessThan(9);
}, 120_000);

const nodes = (p: MarkdownParser, text: string): string => {
  const out: string[] = [];
  p.parse(text).iterate({ enter: (n) => { out.push(`${n.name} ${n.from}-${n.to}`); } });
  return out.join("\n");
};
const markdownFiles = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true, recursive: true }).filter((f) => f.isFile() && f.name.endsWith(".md")).map((f) => relative(root, join(f.parentPath, f.name)));

const PIECES = ["a", "word ", " ", "  ", "   \n", "  \n", "\\\n", "\n", "\n\n", "    code\n", "\t", "\tcode\n", "- ", "1. ", "> ", "# ", " #\n", "**", "*", "`", "``", "|", "|-|-|\n", "[", "](b)", "日本語", "　", "「", "。", "~~", "==", "<br>", "<!-- c -->", ":::note\n", ":::\n", "$", "&amp;", "https://a.b "];
/** The same documents in every run. */
function* generated(count: number): Generator<string> {
  let seed = 1;
  const next = (max: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % max; };
  for (let i = 0; i < count; i++) yield Array.from({ length: 1 + next(40) }, () => PIECES[next(PIECES.length)]!).join("");
}

describe("runs of spaces read as the parser's own rule reads them", () => {
  const without = parser.configure([
    macro.directiveExtension, Strikethrough, Table, TaskList, macro.highlightExtension, macro.footnoteExtension,
    macro.cjkFriendlyEmphasisExtension,
  ]);

  it("in the repository's own documents", () => {
    const files = ["README.md", ...["docs", "tests/fixtures"].filter((d) => existsSync(join(root, d))).flatMap(markdownFiles)];
    for (const file of files) {
      const text = readFileSync(join(root, file), "utf8");
      expect(nodes(mdParser, text) === nodes(without, text), file).toBe(true);
    }
  }, 120_000);

  it("in generated ones", () => {
    let breaks = 0;
    for (const text of generated(20_000)) {
      const tree = nodes(mdParser, text);
      if (tree.includes("HardBreak")) breaks++;
      if (tree !== nodes(without, text)) expect(tree, JSON.stringify(text)).toBe(nodes(without, text));
    }
    expect(breaks).toBeGreaterThan(500);
  }, 120_000);
});

it("a heading's text is what it was", () => {
  const before = (raw: string) => raw.replace(/^\s*#{1,6}\s*/, "").replace(/\s+#*\s*$/, "").trim();
  const pieces = ["#", "##", " ", "  ", "\t", "a", "b#", "　"];
  let seed = 1;
  const next = (max: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % max; };
  for (let i = 0; i < 20_000; i++) {
    const raw = `${"#".repeat(1 + next(6))}${Array.from({ length: next(8) }, () => pieces[next(pieces.length)]!).join("")}`;
    expect(macro.headingText(raw), JSON.stringify(raw)).toBe(before(raw));
  }
});

describe("directives inside each other", () => {
  const LINK = "[Ann](/members/11111111-1111-4111-8111-111111111111)";
  const nested = (levels: number) => `${":::note\n".repeat(levels)}${LINK}\n${":::\n".repeat(levels)}\nafter\n`;
  const html = (md: string) => String(macro.renderMarkdownToHtml(md, macro.builtinMacroRegistry()));

  it("are drawn up to the limit", () => {
    const md = nested(macro.MAX_DIRECTIVE_DEPTH);
    expect(macro.extractMemberMentions(md)).toHaveLength(1);
    expect(macro.readerText(md)).toBe("Ann after");
    expect(html(md).match(/callout-note/g)).toHaveLength(macro.MAX_DIRECTIVE_DEPTH);
  });

  it("are plain text past it, and the text after them stays outside", () => {
    const md = nested(macro.MAX_DIRECTIVE_DEPTH + 3);
    expect(macro.extractMemberMentions(md)).toEqual([]);
    expect(html(md).match(/callout-note/g)).toHaveLength(macro.MAX_DIRECTIVE_DEPTH);
    expect(html(md)).toMatch(/<p>after<\/p>$/);
    const ranges = macro.resolveDirectiveRanges(md);
    expect(ranges).toHaveLength(macro.MAX_DIRECTIVE_DEPTH);
    expect(ranges.every((d) => d.closed)).toBe(true);
    expect(md.slice(ranges[0]!.to)).toBe("\n\nafter\n");
  });
});
