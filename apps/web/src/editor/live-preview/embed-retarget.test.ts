import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { markdownExtension } from "../markdown-config";
import { embedRetargetChange } from "./decorations";
import "../macros"; // side-effect: register embed-page / embed-external so directiveMacroAt resolves them

// An inserted embed block can be re-targeted from the block menu with one Y.Text edit over the
// directive's range. embedRetargetChange computes that change from the editor state.
const mk = (doc: string) => EditorState.create({ doc, extensions: [markdownExtension()] });
const apply = (doc: string, ch: { from: number; to: number; insert: string }) =>
  mk(doc).update({ changes: ch }).state.doc.toString();

describe("embedRetargetChange", () => {
  it("rewrites an :::embed-page target id in place (single canonical change)", () => {
    const doc = "before\n\n:::embed-page\nold-id\n:::\n\nafter";
    const state = mk(doc);
    const pos = doc.indexOf(":::embed-page");
    const ch = embedRetargetChange(state, pos, "embed-page", "new-id")!;
    expect(ch).not.toBeNull();
    // the change spans the directive block and leaves surrounding prose alone
    expect(apply(doc, ch)).toBe("before\n\n:::embed-page\nnew-id\n:::\n\nafter");
    // one change over the block range
    expect(ch.insert).toBe(":::embed-page\nnew-id\n:::");
  });

  it("resolves the block from a caret anywhere inside it", () => {
    const doc = ":::embed-page\nold-id\n:::";
    const state = mk(doc);
    const inside = doc.indexOf("old-id") + 2; // caret on the body line
    const ch = embedRetargetChange(state, inside, "embed-page", "fresh")!;
    expect(apply(doc, ch)).toBe(":::embed-page\nfresh\n:::");
  });

  it("re-targets an :::embed-external URL the same way", () => {
    const doc = ":::embed-external\nhttps://old.example/v\n:::";
    const ch = embedRetargetChange(mk(doc), 0, "embed-external", "https://new.example/w")!;
    expect(apply(doc, ch)).toBe(":::embed-external\nhttps://new.example/w\n:::");
  });

  it("returns null when the position is not the named directive", () => {
    const doc = ":::embed-external\nhttps://x.example\n:::";
    // embed-page requested over an embed-external block
    expect(embedRetargetChange(mk(doc), 0, "embed-page", "id")).toBeNull();
  });

  it("returns null on plain prose", () => {
    const doc = "just a paragraph, no embed here";
    expect(embedRetargetChange(mk(doc), 5, "embed-page", "id")).toBeNull();
  });

  it("preserves the surrounding blank lines", () => {
    const doc = "# Title\n\n:::embed-page\na\n:::\n\n- list\n- items";
    const ch = embedRetargetChange(mk(doc), doc.indexOf(":::embed-page"), "embed-page", "b")!;
    expect(apply(doc, ch)).toBe("# Title\n\n:::embed-page\nb\n:::\n\n- list\n- items");
  });
});
