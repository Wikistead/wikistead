// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  macroEdit,
  islandEditAnchor,
  setMacroRenderActive,
  setNestedEditActive,
  setSlotEditActive,
} from "./macro-edit";
import { macroPresence, type MacroPresence } from "./decorations";
import { macroPresencePublisher } from "../macro-presence-overlay";

// Edit islands publish their anchor to page awareness so peers see an occupancy chip. Covers which
// anchor is chosen (innermost island wins) and that the publisher writes only on open/close.

const mk = (doc: string) => EditorState.create({ doc, extensions: [macroEdit] });

describe("islandEditAnchor", () => {
  it("is null when no island is open", () => {
    expect(islandEditAnchor(mk("```mermaid\ngraph TD\n```"))).toBeNull();
  });

  it("returns the revealed-macro body anchor (macroRenderActiveField.from)", () => {
    const s = mk("```mermaid\ngraph TD\n```")
      .update({ effects: setMacroRenderActive.of({ from: 0, to: 22, raw: true }) }).state;
    expect(islandEditAnchor(s)).toBe("0");
  });

  it("returns the nested editUI island anchor (nestedEditActiveField.anchor)", () => {
    const s = mk("::::columns\n:::column\n```mermaid\nx\n```\n:::\n::::")
      .update({ effects: setNestedEditActive.of({ nested: { from: 22, to: 34 }, anchor: 28, container: { from: 0, to: 60 } }) }).state;
    expect(islandEditAnchor(s)).toBe("28");
  });

  it("returns the slot container anchor (slotEditField.container.from)", () => {
    const s = mk("::::columns\n:::column\nbody\n:::\n::::")
      .update({ effects: setSlotEditActive.of({ container: { from: 0, to: 34 }, index: 0 }) }).state;
    expect(islandEditAnchor(s)).toBe("0");
  });

  it("prefers the innermost island, a slot over the container's revealed macro", () => {
    // Different anchors (slot 0, revealed macro 11) so the check order matters.
    const s = mk("::::columns\n:::column\nbody\n:::\n::::")
      .update({ effects: [
        setMacroRenderActive.of({ from: 11, to: 34, raw: false }),
        setSlotEditActive.of({ container: { from: 0, to: 34 }, index: 1 }),
      ] }).state;
    expect(islandEditAnchor(s)).toBe("0");
  });
});

// A MacroPresence that records each published anchor.
function recordingPresence(): MacroPresence & { calls: (string | null)[] } {
  const calls: (string | null)[] = [];
  return {
    calls,
    set(anchor) { calls.push(anchor); },
    peers() { return []; },
    subscribe() { return () => {}; },
  };
}

function mountPublisher(doc: string, presence: MacroPresence) {
  return new EditorView({
    state: EditorState.create({ doc, extensions: [macroEdit, macroPresence.of(presence), macroPresencePublisher] }),
  });
}

describe("macroPresencePublisher", () => {
  it("does not publish on mount when no island is open", () => {
    const p = recordingPresence();
    const view = mountPublisher("```mermaid\ngraph TD\n```", p);
    expect(p.calls).toEqual([]);
    view.destroy();
  });

  it("publishes the anchor on island-open and clears it on close", () => {
    const p = recordingPresence();
    const view = mountPublisher("```mermaid\ngraph TD\n```\nafter", p);
    view.dispatch({ effects: setMacroRenderActive.of({ from: 0, to: 22, raw: true }) });
    expect(p.calls).toEqual(["0"]);
    view.dispatch({ selection: { anchor: 27 } }); // caret leaves the block
    expect(p.calls).toEqual(["0", null]);
    view.destroy();
  });

  it("does not write on unrelated updates", () => {
    const p = recordingPresence();
    const view = mountPublisher("hello world\n\nmore text", p);
    // With no island open, edits and selection moves must not write, so a modal's anchor stays.
    view.dispatch({ changes: { from: 5, insert: "X" }, selection: { anchor: 6 } });
    view.dispatch({ selection: { anchor: 2 } });
    expect(p.calls).toEqual([]);
    view.destroy();
  });

  it("clears the anchor when the editor is destroyed with an island open", () => {
    const p = recordingPresence();
    const view = mountPublisher("::::columns\n:::column\nbody\n:::\n::::", p);
    view.dispatch({ effects: setSlotEditActive.of({ container: { from: 0, to: 34 }, index: 0 }) });
    expect(p.calls).toEqual(["0"]);
    view.destroy();
    expect(p.calls).toEqual(["0", null]);
  });
});
