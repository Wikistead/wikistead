// @vitest-environment happy-dom
// Another person's deletion is applied as it is. The filters that widen a local deletion (`dd` on a block)
// must not answer it with a change of their own, which would be written back to the shared page.
import { describe, it, expect, afterEach } from "vitest";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import { ySync, ySyncFacet, YSyncConfig } from "y-codemirror.next";
import { buildLivePreviewExtensions } from "./editor-livepreview";
import { vimEnabled, displayMode } from "./live-preview/decorations";
import "./macros";

const views: EditorView[] = [];
afterEach(() => { for (const v of views.splice(0)) v.destroy(); document.body.replaceChildren(); });

function person(doc: Y.Doc): EditorView {
  const text = doc.getText("content");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.toString(),
      extensions: [minimalSetup, vimEnabled.of(false), displayMode.of("live"), buildLivePreviewExtensions({}, { nested: false }), ySyncFacet.of(new YSyncConfig(text, null)), ySync],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

describe("another person deletes a block", () => {
  for (const block of [":::note[Mine]\nbody text\n:::", "```mermaid\ngraph TD\n```"]) {
    for (const newline of [0, 1]) {
      it(`${block.split("\n")[0]}, ${newline ? "with" : "without"} its line break: nothing else is deleted`, () => {
        const a = new Y.Doc(), b = new Y.Doc();
        const doc = `intro\n\n${block}\n\nThe text after the block stays where it is.\n`;
        a.getText("content").insert(0, doc);
        Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
        const viewA = person(a);
        b.getText("content").delete(7, block.length + newline);
        Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
        const want = doc.slice(0, 7) + doc.slice(7 + block.length + newline);
        expect(a.getText("content").toString(), "the shared page").toBe(want);
        expect(viewA.state.doc.toString(), "this editor").toBe(want);
      });
    }
  }
});

it("undoing an inserted block removes that block only", () => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  const rest = "The text after the block stays where it is.\n";
  text.insert(0, rest);
  const view = person(doc);
  const undo = new Y.UndoManager(text, { trackedOrigins: new Set([view.state.facet(ySyncFacet)]) });
  view.dispatch({ changes: { from: 0, insert: ":::note\nbody text\n:::\n" } });
  undo.undo();
  expect(text.toString(), "the shared page").toBe(rest);
  expect(view.state.doc.toString(), "this editor").toBe(rest);
});

it("a deletion made here still takes the whole block (`dd` on its first line)", () => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, "intro\n\n:::note\nbody text\n:::\nafter\n");
  const view = person(doc);
  view.dispatch({ changes: { from: 7, to: 15 } });
  expect(text.toString()).toBe("intro\n\nafter\n");
  expect(view.state.doc.toString()).toBe("intro\n\nafter\n");
});
