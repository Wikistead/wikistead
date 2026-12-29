// The server parses text that anyone may have written, so the time must grow with its length and not with
// the square of it. Lengths are compared with each other, never with a clock limit.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Strikethrough, Table, TaskList, parser, type MarkdownParser } from "@lezer/markdown";
import * as macro from "@wikistead/macro-render";

const { mdParser } = macro;
const root = resolve(import.meta.dirname, "../../../..");

const TOO_MUCH = 9;

/**
 * How much longer `run` takes for a text four times as long: about 4 when time grows with length, 16 with its
 * square. A busy machine can spoil one measurement, so a high one is taken again.
 */
function growth(run: (text: string) => unknown, text: (n: number) => string, n: number): number {
  let least = Infinity;
  for (let i = 0; i < 4 && least >= TOO_MUCH; i++) least = Math.min(least, measure(run, text, n));
  return least;
}

function measure(run: (text: string) => unknown, text: (n: number) => string, n: number): number {
  const best = (s: string) => Math.min(...Array.from({ length: 3 }, () => { const t = performance.now(); run(s); return performance.now() - t; }));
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
  "links without an end": (n) => `# word\n\n${"[a](".repeat(n)}\n`,
  "link titles without an end": (n) => `# word\n\n${"[a](b (c ".repeat(n / 9)}\n`,
  // Finding one character is fast, so these texts are longer.
  "tags without an end": (n) => `# word\n\nx ${"<!A ".repeat(n * 2)}\n`,
  "instructions without an end": (n) => `# word\n\nx ${"<? ".repeat(n * 2)}\n`,
  "comments without an end": (n) => `# word\n\nx ${"<!-- a ".repeat(n * 2)}\n`,
  "addresses without an end": (n) => `# word\n\nx ${"<ab:".repeat(n / 4)} >\n`,
  // Long enough to pass the limit on marks, below which matching them may cost more than their number.
  "marks that match nothing": (n) => `# word\n\n${"*a_ **b__ ".repeat(n)}\n`,
  "pairs of brackets": (n) => `# word\n\n${"[a]".repeat(n * 2)}\n`,
  "headings with the same words": (n) => "# word\n".repeat(n / 7),
  "headings in directives": (n) => ":::note\n# word\n:::\n".repeat(n / 20),
  "lists in lists": (n) => `# word\n\n${"- ".repeat(n)}a\n`,
  "quotes in quotes": (n) => `# word\n\n${">".repeat(n * 2)} a\n`,
  "directives that open in each other": (n) => `# word\n\n${":::note\na\n".repeat(n / 10)}`,
  "directives side by side": (n) => `# word\n\n${":::note\na\n:::\n".repeat(n / 10)}`,
};

describe("the time to read a text grows with its length", () => {
  for (const [pattern, text] of Object.entries(PATTERNS)) {
    it.each(Object.entries(READERS))(`${pattern}: %s`, async (_name, run) => {
      await new Promise((r) => setTimeout(r)); // lets the runner report between the tests
      expect(growth(run, text, 2_000)).toBeLessThan(TOO_MUCH);
    }, 120_000);
  }
});

it("the time to split a tab's body grows with its length", () => {
  expect(growth((s) => macro.parseLayoutItems(s, "tab"), (n) => `:::tab\na${"\n".repeat(n)}b\n:::`, 10_000)).toBeLessThan(TOO_MUCH);
}, 120_000);

const nodes = (p: MarkdownParser, text: string): string => {
  const out: string[] = [];
  p.parse(text).iterate({ enter: (n) => { out.push(`${n.name} ${n.from}-${n.to}`); } });
  return out.join("\n");
};
const markdownFiles = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true, recursive: true }).filter((f) => f.isFile() && f.name.endsWith(".md")).map((f) => relative(root, join(f.parentPath, f.name)));

const PIECES = ["a", "word ", " ", "  ", "   \n", "  \n", "\\\n", "\n", "\n\n", "    code\n", "\t", "\tcode\n", "- ", "1. ", "> ", "# ", " #\n", "**", "*", "`", "``", "|", "|-|-|\n", "[", "](b)", "日本語", "　", "「", "。", "~~", "==", "<br>", "<!-- c -->", ":::note\n", ":::\n", "$", "&amp;", "https://a.b ", "<", ">", "<!--", "-->", "<?", "?>", "<a:b", "<![CDATA[", "]]>", "<!A", "(", ")", "](", "\""];
/** The same documents in every run. */
function* generated(count: number): Generator<string> {
  let seed = 1;
  const next = (max: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % max; };
  for (let i = 0; i < count; i++) yield Array.from({ length: 1 + next(40) }, () => PIECES[next(PIECES.length)]!).join("");
}

describe("pages read as the parser's own rules read them", () => {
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

describe("the marks of one paragraph", () => {
  const LINK = "[Ann](/members/11111111-1111-4111-8111-111111111111)";
  const many = (n: number) => "**a** ".repeat(n);

  it("are read up to the limit", () => {
    const md = many(macro.MAX_INLINE_PARTS / 2 - 10) + LINK; // two marks each
    expect(macro.extractMemberMentions(md)).toHaveLength(1);
  });

  it("are plain text past it, in that paragraph only", () => {
    const md = `${many(macro.MAX_INLINE_PARTS * 2)}${LINK}\n\n${LINK} b`;
    expect(macro.extractMemberMentions(md)).toHaveLength(1);
    expect(macro.readerText(md)).toContain(`**a** ${LINK} Ann b`);
  });
});

describe("quotes and lists inside each other", () => {
  const html = (md: string) => String(macro.renderMarkdownToHtml(md));

  it("are drawn up to the limit", () => {
    expect(html(`${">".repeat(macro.MAX_BLOCK_DEPTH)} a`).match(/<blockquote>/g)).toHaveLength(macro.MAX_BLOCK_DEPTH);
  });

  it("are plain text past it, and no text is lost", () => {
    expect(macro.readerText(`${">".repeat(macro.MAX_BLOCK_DEPTH + 3)} a`)).toBe(">>> a");
    expect(macro.readerText(`${"- ".repeat(macro.MAX_BLOCK_DEPTH)}a`)).toMatch(/^(- )+a$/);
  });

  it("keep every item of the deepest list", () => {
    for (let levels = 48; levels < 53; levels++) {
      const indent = "  ".repeat(levels - 1);
      const items = html(`${"- ".repeat(levels)}a\n${indent}- b\n${indent}- c`).match(/<li>(?:<p>)?[abc](?:<\/p>)?<\/li>/g);
      if (levels <= macro.MAX_BLOCK_DEPTH / 2) expect(items).toHaveLength(3);
    }
  });
});

describe("table rows shorter than the header", () => {
  const cells = (md: string) => String(macro.renderMarkdownToHtml(md)).match(/<td>/g)?.length ?? 0;
  const table = (columns: number, rows: number) => `${"|a".repeat(columns)}|\n${"|-".repeat(columns)}|\n${"|b|\n".repeat(rows)}`;

  it("get their empty cells", () => {
    expect(cells(table(20, 50))).toBe(1_000);
  });

  it("add no more of them to a page than the limit", () => {
    const max = macro.MAX_ADDED_CELLS + 1_000;
    expect(cells(table(1_000, 500))).toBeLessThanOrEqual(max);
    expect(cells(`${table(300, 200)}\n`.repeat(4))).toBeLessThanOrEqual(max);
    expect(cells(`:::note\n${table(300, 200)}:::\n\n`.repeat(4)), "in directives").toBeLessThanOrEqual(max);
    expect(macro.readerText(table(1_000, 500)).match(/b/g), "every written cell stays").toHaveLength(500);
  });
});
