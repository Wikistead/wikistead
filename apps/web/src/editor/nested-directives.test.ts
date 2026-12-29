// @vitest-environment happy-dom
// A reader must see every word of a page. A line of colons closes the innermost open directive, whatever its
// length, as in Pandoc (https://pandoc.org/MANUAL.html#extension-fenced_divs), and what follows stands outside.
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import {
  builtinMacroRegistry, extractHeadingsFromMarkdown, extractMemberMentions, findSectionsByTitle, mdParser, readerText,
  renderMarkdownToHtml, resolveDirectiveRanges, sliceSectionBySlug,
} from "@wikistead/macro-render";
import { markdownExtension } from "./markdown-config";
import { renderMarkdownToDom } from "./macros/md-render";

const html = (md: string) => String(renderMarkdownToHtml(md, builtinMacroRegistry()));
const dom = (md: string) => { const el = document.createElement("div"); el.append(renderMarkdownToDom(md)); return el.textContent ?? ""; };

type Range = [from: number, to: number];
function directiveNodes(iterate: (enter: (n: { name: string; from: number; to: number }) => void) => void): Range[] {
  const out: Range[] = [];
  iterate((n) => { if (n.name === "Directive") out.push([n.from, n.to]); });
  return out;
}
const parsed = (md: string) => directiveNodes((enter) => mdParser.parse(md).iterate({ enter: (n) => { enter(n); } }));
function inEditor(md: string): Range[] {
  const state = EditorState.create({ doc: md, extensions: [markdownExtension()] });
  return directiveNodes((enter) => ensureSyntaxTree(state, md.length, 10_000)!.iterate({ enter: (n) => { enter(n); } }));
}

describe("text after nested directives", () => {
  const CASES: Array<[string, string]> = [
    ["no empty line", ":::note\n:::tip\ninside\n:::\n:::\nafter"],
    ["columns", ":::columns\n:::column\ninside\n:::\n:::column\nmore\n:::\n:::\nafter"],
    ["a shorter closing line", "::::note\ninside\n:::\nafter"],
    ["a list before the closing line", ":::note\n:::tip\n- inside\n:::\n:::\nafter"],
    ["an indented closing line", ":::note\ninside\n :::\nmore\n:::\nafter"],
    ["a table", ":::note\n:::tip\ninside\n:::\n:::\n| after |\n| --- |\n| b |"],
    ["a list", ":::note\n:::tip\ninside\n:::\n:::\n3. after"],
  ];
  it.each(CASES)("is shown: %s", (_name, md) => {
    expect(readerText(md)).toMatch(/inside.*after/);
    expect(html(md)).toMatch(/inside[\s\S]*<\/div>[\s\S]*after/);
    expect(dom(md)).toMatch(/inside[\s\S]*after/);
  });

  it("is read as the block it is", () => {
    const md = (rest: string) => `:::note\n:::tip\nx\n:::\n:::\n${rest}`;
    expect(html(md("| a |\n| --- |\n| b |"))).toContain("<table>");
    expect(html(md("3. a"))).toContain("<ol>");
    expect(extractHeadingsFromMarkdown(md("# After\n\nend")).map((h) => h.text)).toEqual(["After"]);
    expect(sliceSectionBySlug(md("# After\n\nend"), "after")).toBe("# After\n\nend");
    expect(findSectionsByTitle(md("# After\n\nend"), "After")).toHaveLength(1);
    expect(extractMemberMentions(md("[Ann](/members/11111111-1111-4111-8111-111111111111)"))).toHaveLength(1);
  });
});

// Fences the range resolver and the parser do not read alike.
const UNTIDY = [" :::", "  :::tip", "- :::note", "  :::", "> :::note", "> :::", "```", "~~~", "    :::", "- - :::tip", "<div>"];

describe("a closing line inside code", () => {
  it.each([
    ["shown in code", ":::note\n```\n:::tip\ncode\n:::\nmore\n```\nend\n:::\n\nafter"],
    ["shown in code, with a longer fence outside", "::::note\n```\n:::tip\ncode\n:::\nmore\n```\nend\n::::\n\nafter"],
  ])("leaves the code whole: %s", (_name, md) => {
    expect(html(md)).toContain("<pre><code>:::tip\ncode\n:::\nmore</code></pre>");
    expect(parsed(md)).toEqual([[0, md.indexOf("\n\nafter")]]);
    expect(inEditor(md)).toEqual(parsed(md));
  });

  it("shows the text after the directive once, when the code goes on past its end", () => {
    const md = ":::zz\n- ```\n  code\n  :::\n  ```\n:::\n\nafter one\n\nafter two";
    for (const read of [readerText, html, dom]) expect(read(md).match(/after (one|two)/g), read.name).toEqual(["after one", "after two"]);
  });
});

/** The same documents in every run: nested directives with a numbered word in every place that holds text. */
function* documents(count: number, untidy = false): Generator<{ md: string; words: string[] }> {
  let seed = 1;
  const next = (max: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % max; };
  const NAMES = ["note", "tip", "details", "zz"];
  for (let i = 0; i < count; i++) {
    const words: string[] = [];
    const word = () => { words.push(`w${words.length}x`); return words[words.length - 1]!; };
    const BLOCKS = [
      () => word(), () => word(), () => `${word()}\n${word()}`, () => `- ${word()}\n- ${word()}`, () => `> ${word()}`, () => `# ${word()}`,
      () => `1. ${word()}\n   ${word()}`, () => `| ${word()} |\n| --- |\n| ${word()} |`, () => `**${word()}** \`${word()}\``, () => `    ${word()}`, () => `${word()}\n===`,
    ];
    const lines: string[] = [];
    let open = 0;
    for (let k = 0, n = 3 + next(14); k < n; k++) {
      const what = next(10);
      if (untidy && what === 9) lines.push(UNTIDY[next(UNTIDY.length)]!);
      else if (what < 3) { lines.push(`${":".repeat(3 + next(3))}${NAMES[next(NAMES.length)]}`); open++; }
      else if (what < 6 && open > 0) { lines.push(":".repeat(3 + next(3))); open--; }
      else lines.push(BLOCKS[next(BLOCKS.length)]!());
      if (next(3) === 0) lines.push("");
    }
    if (next(4)) while (open-- > 0) lines.push(":::");
    lines.push(word());
    yield { md: lines.join("\n"), words };
  }
}

describe("generated documents with nested directives", () => {
  it("lose no word for any reader, and show none twice", () => {
    for (const { md, words } of documents(1_500)) {
      for (const [name, read] of Object.entries({ readerText, html, dom })) {
        const text = read(md);
        const seen = words.map((w) => text.split(w).length - 1);
        if (seen.some((n) => n !== 1)) expect(seen, `${name}: ${JSON.stringify(md)}`).toEqual(words.map(() => 1));
      }
    }
  }, 120_000);

  it("lose no word when the fences are untidy either", () => {
    for (const { md, words } of documents(2_500, true)) {
      for (const [name, read] of Object.entries({ readerText, html, dom })) {
        const text = read(md);
        const lost = words.filter((w) => !text.includes(w));
        if (lost.length) expect(lost, `${name}: ${JSON.stringify(md)}`).toEqual([]);
      }
    }
  }, 120_000);

  it("have the same directives for the parser, the editor and the range resolver", () => {
    for (const { md } of documents(1_500)) {
      const ranges = resolveDirectiveRanges(md).map((d): Range => [d.from, d.to]);
      const tree = parsed(md);
      if (JSON.stringify(tree) !== JSON.stringify(ranges)) expect(tree, JSON.stringify(md)).toEqual(ranges);
      expect(inEditor(md)).toEqual(tree);
    }
  }, 120_000);
});
