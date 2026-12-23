import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { collectInternalLinks, planLinkStatusRequest, LINK_STATUS_REQUEST_CAP } from "./dead-links";

// The dead-link overlay collects `/p/<id>` targets from the same Link nodes and linkHref sanitizer
// as link rendering. External URLs, attachment links and plain text are excluded.
const mk = (doc: string) => EditorState.create({ doc, extensions: [markdownExtension()] });
const ids = (doc: string) => collectInternalLinks(mk(doc)).map((l) => l.id);

describe("collectInternalLinks", () => {
  it("collects the id of an internal /p/<id> link", () => {
    const doc = "see [the target](/p/abc-123) here";
    const found = collectInternalLinks(mk(doc));
    expect(found.map((l) => l.id)).toEqual(["abc-123"]);
    // the range spans the whole Link node (so the dead mark layers over the same span as cm-lp-link)
    expect(doc.slice(found[0]!.from, found[0]!.to)).toBe("[the target](/p/abc-123)");
  });

  it("collects multiple internal links and strips any query/hash from the id", () => {
    expect(ids("[a](/p/one) and [b](/p/two?x=1) and [c](/p/three#frag)")).toEqual(["one", "two", "three"]);
  });

  it("excludes external links", () => {
    expect(ids("[x](https://example.com/p/notapage) [y](mailto:a@b.c) [z](http://p/nope)")).toEqual([]);
  });

  it("excludes attachment links and other non-/p paths", () => {
    expect(ids("[file](wks-attachment:xyz) [home](/) [rel](/other/abc)")).toEqual([]);
  });

  it("ignores plain text that merely looks like a path (no Link node)", () => {
    expect(ids("just text /p/abc not a link")).toEqual([]);
  });
});

// The status request covers only the visible ranges, and is capped: `page#view` is an expensive
// check, so off-screen links are not asked about until they scroll into view.
describe("the fetch asks about the visible part of the document", () => {
  const link = (id: string) => `see [target](/p/${id})`;
  // Three links, one per line, at known offsets.
  const doc = [link("first"), link("second"), link("third")].join("\n");
  const state = mk(doc);
  const lineRange = (n: number) => {
    const line = state.doc.line(n);
    return { from: line.from, to: line.to };
  };

  it("a range collects only the links inside it", () => {
    expect(collectInternalLinks(state, [lineRange(2)]).map((l) => l.id)).toEqual(["second"]);
  });

  it("several ranges collect their union, in document order", () => {
    expect(collectInternalLinks(state, [lineRange(1), lineRange(3)]).map((l) => l.id)).toEqual(["first", "third"]);
  });

  it("collects the whole document when given no ranges", () => {
    // The decoration build relies on this.
    expect(collectInternalLinks(state).map((l) => l.id)).toEqual(["first", "second", "third"]);
  });

  it("a link straddling two ranges is collected once, not twice", () => {
    // A viewport can arrive as several ranges, and a node overlapping two is entered by each.
    const one = mk(link("straddler"));
    const mid = Math.floor(one.doc.length / 2);
    const found = collectInternalLinks(one, [{ from: 0, to: mid }, { from: mid, to: one.doc.length }]);
    expect(found.map((l) => l.id)).toEqual(["straddler"]);
  });
});

describe("planning the request", () => {
  const cands = (...ids: string[]) => ids.map((id) => ({ id }));
  const none = new Map<string, boolean>();
  const nothingPending = new Set<string>();

  it("asks only about ids with no answer yet and none in flight", () => {
    const known = new Map([["answered", true], ["also-answered", false]]);
    const pending = new Set(["in-flight"]);
    expect(planLinkStatusRequest(cands("answered", "in-flight", "new", "also-answered"), known, pending, 256))
      .toEqual(["new"]);
  });

  it("asks about a repeated link once", () => {
    expect(planLinkStatusRequest(cands("same", "same", "same"), none, nothingPending, 256)).toEqual(["same"]);
  });

  it("never exceeds the request cap", () => {
    // The route trims longer lists without saying so, and a missing id reads as dead, so live links
    // past the cap would be struck through.
    const many = cands(...Array.from({ length: 400 }, (_, i) => `p${i}`));
    const batch = planLinkStatusRequest(many, none, nothingPending, LINK_STATUS_REQUEST_CAP);
    expect(batch).toHaveLength(LINK_STATUS_REQUEST_CAP);
    expect(batch[0]).toBe("p0"); // document order, so the visible links go first
  });

  it("asks about the remaining ids next time", () => {
    const many = cands(...Array.from({ length: 300 }, (_, i) => `p${i}`));
    const first = planLinkStatusRequest(many, none, nothingPending, LINK_STATUS_REQUEST_CAP);
    const answered = new Map(first.map((id) => [id, true] as const));
    const second = planLinkStatusRequest(many, answered, nothingPending, LINK_STATUS_REQUEST_CAP);
    expect(second).toHaveLength(300 - LINK_STATUS_REQUEST_CAP);
    expect(new Set([...first, ...second]).size, "some id was never asked about").toBe(300);
  });
});
