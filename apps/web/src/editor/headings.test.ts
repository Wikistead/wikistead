// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { markdownExtension } from "./markdown-config";
import { slugify, extractHeadings } from "./headings";
import { extractHeadingsFromMarkdown, sliceSectionBySlug, sliceBlockByAnchor } from "@wikistead/macro-render";

const stateOf = (doc: string) => EditorState.create({ doc, extensions: [markdownExtension()] });

describe("slugify (TOC anchors)", () => {
  it("lowercases, hyphenates spaces, drops punctuation", () => {
    expect(slugify("Hello, World!", new Set())).toBe("hello-world");
  });
  it("dedupes repeats with a numeric suffix (distinct anchors)", () => {
    const seen = new Set<string>();
    expect(slugify("Intro", seen)).toBe("intro");
    expect(slugify("Intro", seen)).toBe("intro-2");
    expect(slugify("Intro", seen)).toBe("intro-3");
  });
  it("falls back to 'section' for empty/punctuation-only text", () => {
    expect(slugify("!!!", new Set())).toBe("section");
  });
  // Unicode letters and numbers are kept, as in github-slugger, so CJK headings get real slugs.
  it("keeps Unicode (Japanese) heading text", () => {
    expect(slugify("日本語の見出し", new Set())).toBe("日本語の見出し");
    expect(slugify("導入 と 背景", new Set())).toBe("導入-と-背景");
  });
  it("drops punctuation but keeps mixed CJK/ASCII words", () => {
    expect(slugify("設計（案）: API v2!", new Set())).toBe("設計案-api-v2");
  });
  it("dedupes CJK repeats too", () => {
    const seen = new Set<string>();
    expect(slugify("概要", seen)).toBe("概要");
    expect(slugify("概要", seen)).toBe("概要-2");
  });
});

describe("extractHeadings (TOC, from the syntax tree)", () => {
  it("returns ordered headings with level + text + unique slug", () => {
    const hs = extractHeadings(stateOf("# Title\n\nintro\n\n## Section A\n\n### Deep\n\n## Section A\n"));
    expect(hs.map((h) => [h.level, h.text])).toEqual([
      [1, "Title"], [2, "Section A"], [3, "Deep"], [2, "Section A"],
    ]);
    expect(hs.map((h) => h.slug)).toEqual(["title", "section-a", "deep", "section-a-2"]); // deduped
    expect(hs[0]!.from).toBe(0); // first heading at doc start (scroll target)
  });

  it("ignores a '#' inside a fenced code block", () => {
    const hs = extractHeadings(stateOf("# Real\n\n```sh\n# not a heading\n```\n\n## Also real\n"));
    expect(hs.map((h) => h.text)).toEqual(["Real", "Also real"]); // the code-fence '#' is excluded
  });
});

// The editor and server extractors must agree, since they produce both TOC anchors and section
// transclusion boundaries. Otherwise a `#slug` link could resolve to a different section.
describe("extracts the same headings in the editor as the shared server extractor", () => {
  const docs = [
    "# Title\n\nintro\n\n## Section A\n\n### Deep\n\n## Section A\n", // dedup
    "# 導入\n\n本文\n\n## 設計（案）: API v2\n\nx\n", // CJK + punctuation
    "# Real\n\n```sh\n# not a heading\n```\n\n## Also real\n", // fence guard
    ":::note\n# inside a directive body\n:::\n\n## top\n", // a heading in a directive body is a section
  ];
  for (const [i, md] of docs.entries()) {
    it(`agrees on level+text+slug for doc #${i}`, () => {
      const editor = extractHeadings(stateOf(md)).map((h) => [h.level, h.text, h.slug]);
      const shared = extractHeadingsFromMarkdown(md).map((h) => [h.level, h.text, h.slug]);
      expect(shared).toEqual(editor);
    });
  }
});

describe("sliceSectionBySlug (section boundaries)", () => {
  const doc = "# Intro\n\nintro body\n\n## Details\n\ndetail body\n\n# Other\n\nother body\n";

  it("slices a subsection up to the next same-or-higher heading", () => {
    expect(sliceSectionBySlug(doc, "details")).toBe("## Details\n\ndetail body");
  });
  it("a top-level section keeps its nested subsections (stops at the next H1)", () => {
    expect(sliceSectionBySlug(doc, "intro")).toBe("# Intro\n\nintro body\n\n## Details\n\ndetail body");
  });
  it("the last section runs to end-of-document", () => {
    expect(sliceSectionBySlug(doc, "other")).toBe("# Other\n\nother body");
  });
  it("returns null for an unknown slug", () => {
    expect(sliceSectionBySlug(doc, "nope")).toBeNull();
  });
});

describe("sliceBlockByAnchor (block refs)", () => {
  const doc = "para one\n\nsecond para ^abc\n\n- item a\n- item b ^item2\n\n```js\ncode ^infence\n```\n";

  it("resolves a paragraph block by its ^id, with the marker stripped", () => {
    expect(sliceBlockByAnchor(doc, "abc")).toBe("second para");
  });
  it("resolves a list item, keeping the `-`", () => {
    expect(sliceBlockByAnchor(doc, "item2")).toBe("- item b");
  });
  it("resolves a fenced code block including its fences", () => {
    expect(sliceBlockByAnchor(doc, "infence")).toBe("```js\ncode\n```");
  });
  it("returns null for an unknown id", () => {
    expect(sliceBlockByAnchor(doc, "missing")).toBeNull();
  });
  it("returns null for an invalid id", () => {
    expect(sliceBlockByAnchor(doc, "ab")).toBeNull();
    expect(sliceBlockByAnchor(doc, "Bad_Id")).toBeNull();
  });
  it("resolves a duplicate id to the first match", () => {
    expect(sliceBlockByAnchor("first ^dup\n\nsecond ^dup\n", "dup")).toBe("first");
  });
});
