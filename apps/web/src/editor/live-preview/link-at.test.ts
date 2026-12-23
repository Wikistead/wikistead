// @vitest-environment happy-dom
// linkAt and unlink, tested against the syntax tree.
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxTree, ensureSyntaxTree } from "@codemirror/language";
import { linkAt, linksTouching, linkLabel, linkUrl } from "./link-at";
import { unlink } from "./commands";
import { EditorView } from "@codemirror/view";

const state = (doc: string) => {
  const s = EditorState.create({ doc, extensions: [markdown()] });
  ensureSyntaxTree(s, doc.length, 5000);
  return s;
};

describe("linkAt", () => {
  it("finds a link inside a paragraph-wide selection", () => {
    const doc = "aa [foo](http://x) bb";
    const s = state(doc);
    const hit = linkAt(s, 0, doc.length);
    expect(hit, "both endpoints resolve outside the Link; only iterate sees it").not.toBeNull();
    expect(linkLabel(s, hit!)).toBe("foo");
    expect(linkUrl(s, hit!)).toBe("http://x");
  });

  it("counts a cursor at either edge as inside", () => {
    const doc = "x [a](http://u) y";
    const s = state(doc);
    const from = doc.indexOf("["), to = doc.indexOf(")") + 1;
    expect(linkAt(s, from, from), "left edge").not.toBeNull();
    expect(linkAt(s, to, to), "right edge").not.toBeNull();
    expect(linkAt(s, 0, 0), "well outside").toBeNull();
  });

  it("picks the first link a selection touches", () => {
    const doc = "[a](http://1) mid [b](http://2)";
    const s = state(doc);
    const hits = linksTouching(s, 0, doc.length);
    expect(hits).toHaveLength(2);
    expect(linkUrl(s, linkAt(s, 5, doc.length)!), "straddling both answers the first touched").toBe("http://1");
  });
});

describe("link-like nodes linkAt does not handle", () => {
  it("ignores autolinks, bare URLs and images", () => {
    for (const doc of ["see <http://x> here", "see http://x here", "an ![alt](http://img) here"]) {
      expect(linkAt(state(doc), 0, doc.length), doc).toBeNull();
    }
  });

  it("finds a reference link without a URL", () => {
    const doc = "see [a][ref] here\n\n[ref]: http://x\n";
    const s = state(doc);
    const hit = linkAt(s, 4, 12);
    expect(hit).not.toBeNull();
    expect(hit!.hasUrl).toBe(false);
    expect(linkUrl(s, hit!)).toBe("");
  });
});

describe("unlink", () => {
  const runUnlink = (doc: string, selFrom: number, selTo: number) => {
    const view = new EditorView({ state: EditorState.create({ doc, extensions: [markdown()] }) });
    ensureSyntaxTree(view.state, doc.length, 5000);
    view.dispatch({ selection: { anchor: selFrom, head: selTo } });
    unlink(view);
    const out = view.state.doc.toString();
    ensureSyntaxTree(view.state, out.length, 5000);
    let links = 0;
    syntaxTree(view.state).iterate({ enter: (n) => { if (n.name === "Link") links++; } });
    view.destroy();
    return { out, links };
  };

  it("keeps only the label when the cursor is inside the link", () => {
    const doc = "aa [foo](http://x) bb";
    const r = runUnlink(doc, doc.indexOf("foo") + 1, doc.indexOf("foo") + 1);
    expect(r.out).toBe("aa foo bb");
    expect(r.links).toBe(0);
    expect(r.out.includes("](")).toBe(false);
  });

  it("replaces the whole link even for a partial selection", () => {
    const doc = "aa [foo bar](http://x) bb";
    const r = runUnlink(doc, doc.indexOf("foo"), doc.indexOf("foo") + 2); // 2 chars inside the label
    expect(r.out).toBe("aa foo bar bb");
    expect(r.links).toBe(0);
    expect(r.out.includes("](")).toBe(false);
  });

  it("does nothing away from a link", () => {
    for (const doc of ["plain text", "see <http://x> here", "an ![alt](http://img) here"]) {
      const r = runUnlink(doc, 0, doc.length);
      expect(r.out, doc).toBe(doc);
    }
  });
});

describe("nested link scan", () => {
  it("reports no link inside a link label for a plain document", () => {
    const doc = "x [a](http://1) y";
    const s = state(doc);
    let nested = 0;
    syntaxTree(s).iterate({ enter: (n) => {
      if (n.name !== "Link") return;
      let inner = 0;
      syntaxTree(s).iterate({ from: n.from + 1, to: n.to - 1, enter: (m) => { if (m.name === "Link" && (m.from !== n.from || m.to !== n.to)) inner++; } });
      nested += inner;
    } });
    expect(nested).toBe(0);
  });
});
