// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { renderMarkdownToHtml, cjkFriendlyFlanking, classifyCodePoint } from "@wikistead/macro-render";
import { markdownExtension } from "./markdown-config";
import { renderMarkdownToDom } from "./macros/md-render";

// CJK-friendly emphasis. Every surface (the CM6 live preview's parse, the browser DOM
// renderer and the server HTML renderer) must open/close `**` next to full-width punctuation, while
// non-CJK text keeps strict CommonMark flanking.

/** [source, the text that must end up strong] */
const CJK_CASES: Array<[string, string]> = [
  ["これは**「強調」**です", "「強調」"],
  ["**分割器（セグメンタ）**を使います", "分割器（セグメンタ）"],
  ["文。**次の文。**配備", "次の文。"],
  ["**Pro（年払い）**というボタン", "Pro（年払い）"],
];

/** Strict CommonMark results that must not change: [source, strong texts]. */
const STRICT_CASES: Array<[string, string[]]> = [
  ['a**"b"**c', []], // ASCII punctuation between letters stays literal
  ["foo**bar**baz", ["bar"]], // intraword `*` still works
  ["**foo**", ["foo"]],
  ["a ** b ** c", []], // whitespace-flanked runs never open
  ['**"quoted"** text', ['"quoted"']],
];

function editorStrongTexts(src: string): string[] {
  const state = EditorState.create({ doc: src, extensions: [markdownExtension()] });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000);
  if (!tree) throw new Error("no syntax tree");
  const out: string[] = [];
  tree.iterate({
    enter(n) {
      if (n.name !== "StrongEmphasis") return;
      // Strip the two EmphasisMark children (`**` on each side).
      out.push(state.doc.sliceString(n.from + 2, n.to - 2));
    },
  });
  return out;
}

function domStrongTexts(src: string): string[] {
  const d = document.createElement("div");
  d.appendChild(renderMarkdownToDom(src));
  return Array.from(d.querySelectorAll("strong")).map((s) => s.textContent ?? "");
}

function htmlStrongTexts(src: string): string[] {
  const out = renderMarkdownToHtml(src);
  const d = document.createElement("div");
  d.innerHTML = String(out);
  return Array.from(d.querySelectorAll("strong")).map((s) => s.textContent ?? "");
}

const SURFACES: Array<[string, (src: string) => string[]]> = [
  ["editor parse (live preview)", editorStrongTexts],
  ["browser DOM renderer", domStrongTexts],
  ["server HTML renderer", htmlStrongTexts],
];

describe.each(SURFACES)("applies CJK-friendly emphasis in %s", (_name, strongTexts) => {
  it.each(CJK_CASES)("bolds %s", (src, strong) => {
    expect(strongTexts(src)).toEqual([strong]);
  });

  it.each(STRICT_CASES)("keeps strict CommonMark for %s", (src, strong) => {
    expect(strongTexts(src)).toEqual(strong);
  });
});

describe("CJK-friendly single-`*` emphasis", () => {
  it("emphasises *「強調」* in the DOM and server renderers", () => {
    const d = document.createElement("div");
    d.appendChild(renderMarkdownToDom("これは*「強調」*です"));
    expect(d.querySelector("em")?.textContent).toBe("「強調」");
    expect(String(renderMarkdownToHtml("これは*「強調」*です"))).toContain("<em>「強調」</em>");
  });
});

describe("cjkFriendlyFlanking predicate", () => {
  const cls = (ch: string | undefined) => classifyCodePoint(ch === undefined ? undefined : ch.codePointAt(0));

  it("classifies full-width punctuation as CJK punctuation and ASCII as plain punctuation", () => {
    expect(cls("」")).toBe("cjkPunct");
    expect(cls("（")).toBe("cjkPunct");
    expect(cls("。")).toBe("cjkPunct");
    expect(cls('"')).toBe("punct");
    expect(cls("漢")).toBe("cjk");
    expect(cls("한")).toBe("cjk");
    expect(cls("a")).toBe("other");
    expect(cls("😀")).toBe("punct"); // a symbol (So), and emoji presentation is excluded from CJK
    expect(cls(" ")).toBe("space");
    expect(cls(undefined)).toBe("none");
  });

  it("closes after CJK punctuation before a letter, but not after ASCII punctuation", () => {
    expect(cjkFriendlyFlanking("cjkPunct", "cjk", false).canClose).toBe(true);
    expect(cjkFriendlyFlanking("punct", "other", false).canClose).toBe(false);
  });

  it("does not let `_` open intraword between CJK letters (underscore rule unchanged)", () => {
    expect(cjkFriendlyFlanking("cjk", "cjk", true)).toEqual({ canOpen: false, canClose: false });
  });
});
