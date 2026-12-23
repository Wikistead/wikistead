// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { mountSourceEditor } from "./source-editor";

// Minimal awareness stub with no remote peers. Text sync does not depend on awareness.
function awarenessStub(doc: Y.Doc): unknown {
  const states = new Map<number, Record<string, unknown>>();
  return {
    doc,
    clientID: doc.clientID,
    states,
    meta: new Map(),
    getStates: () => states,
    getLocalState: () => ({}),
    setLocalState: () => {},
    setLocalStateField: () => {},
    on: () => {},
    off: () => {},
    destroy: () => {},
  };
}

// Source editor bound to a shared temporary Y.Text: two synced editors converge, and without collab
// the editor keeps its private doc.

// Two Y.Docs relaying updates to each other synchronously, like the room server.
function pairedDocs() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.on("update", (u: Uint8Array) => Y.applyUpdate(b, u));
  b.on("update", (u: Uint8Array) => Y.applyUpdate(a, u));
  return { a, b };
}

describe("mountSourceEditor collab binding", () => {
  it("initialises from the shared body and syncs an edit to the peer's editor", () => {
    const { a: docA, b: docB } = pairedDocs();
    const textA = docA.getText("body");
    const textB = docB.getText("body");
    textA.insert(0, "seed"); // syncs to docB before the editors mount

    const parentA = document.createElement("div");
    const parentB = document.createElement("div");
    document.body.append(parentA, parentB);
    const A = mountSourceEditor({
      parent: parentA, doc: "IGNORED", dark: false, testid: "src-a",
      collab: { text: textA, awareness: awarenessStub(docA) }, onInput: () => {}, onCommit: () => {},
    });
    const B = mountSourceEditor({
      parent: parentB, doc: "IGNORED", dark: false, testid: "src-b",
      collab: { text: textB, awareness: awarenessStub(docB) }, onInput: () => {}, onCommit: () => {},
    });

    // Both editors start from the shared body. The passed `doc` is ignored.
    expect(A.getValue()).toBe("seed");
    expect(B.getValue()).toBe("seed");

    // An edit in A reaches B's editor through textA and textB.
    A.view.dispatch({ changes: { from: 4, insert: " more" } });
    expect(textA.toString()).toBe("seed more");
    expect(B.getValue()).toBe("seed more");

    A.destroy();
    B.destroy();
  });

  it("keeps a private doc from `doc` without collab", () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const A = mountSourceEditor({
      parent, doc: "local text", dark: false, testid: "src-lone", onInput: () => {}, onCommit: () => {},
    });
    expect(A.getValue()).toBe("local text");
    A.view.dispatch({ changes: { from: 10, insert: "!" } });
    expect(A.getValue()).toBe("local text!");
    A.destroy();
  });
});
