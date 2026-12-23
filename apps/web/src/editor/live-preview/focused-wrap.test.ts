// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { focusedWrap } from "./affordance-layout";

// Exactly one block is focused: the innermost holding the caret, else the innermost under the pointer.
// With the caret in an inner :::note, the note owns the affordance (the parent columns do not).

// A wrap at a known rectangle. happy-dom has no layout, so the rects are stubbed.
function wrap(parent: HTMLElement, rect: { top: number; bottom: number; left: number; right: number }, cls = "cm-lp-macro-wrap") {
  const el = parent.ownerDocument.createElement("div");
  el.className = cls;
  if (cls === "slot") { el.className = "cm-lp-nested-slot"; el.setAttribute("data-mac-pos", "12"); }
  el.getBoundingClientRect = () => ({
    top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
    width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top, toJSON: () => ({}),
  }) as DOMRect;
  parent.appendChild(el);
  return el;
}

function fakeView(dom: HTMLElement, caret: { top: number; bottom: number; left: number } | null) {
  return {
    dom,
    state: { selection: { main: { head: 42 } } },
    coordsAtPos: () => (caret ? { top: caret.top, bottom: caret.bottom, left: caret.left, right: caret.left } : null),
  } as unknown as Parameters<typeof focusedWrap>[0];
}

describe("which block is focused", () => {
  // As in the real DOM, a macro nested in a layout container has no wrap of its own. The container
  // tags its slot with `data-mac-pos`.
  const build = () => {
    const root = document.createElement("div");
    // outer columns 100..300, inner note 150..200 as a slot, unrelated tabs block 400..500
    const outer = wrap(root, { top: 100, bottom: 300, left: 0, right: 500 });
    const inner = wrap(outer, { top: 150, bottom: 200, left: 20, right: 480 }, "slot");
    const unrelated = wrap(root, { top: 400, bottom: 500, left: 0, right: 500 });
    return { root, outer, inner, unrelated };
  };

  it("focuses the inner block when the caret is inside it", () => {
    const { root, inner } = build();
    const view = fakeView(root, { top: 160, bottom: 172, left: 100 });
    expect(focusedWrap(view, null)).toBe(inner);
  });

  it("prefers the caret over the pointer", () => {
    const { root, inner } = build();
    const view = fakeView(root, { top: 160, bottom: 172, left: 100 });
    // pointer sits over the unrelated block, and the caret still decides
    expect(focusedWrap(view, { x: 250, y: 450 })).toBe(inner);
  });

  it("uses the innermost block under the pointer when the caret is outside", () => {
    const { root, inner, outer } = build();
    const view = fakeView(root, { top: 900, bottom: 912, left: 10 }); // caret below everything
    expect(focusedWrap(view, { x: 100, y: 175 }), "inside the nested one").toBe(inner);
    expect(focusedWrap(view, { x: 100, y: 280 }), "inside the container only").toBe(outer);
  });

  it("focuses nothing when neither caret nor pointer is on a block", () => {
    const { root } = build();
    const view = fakeView(root, { top: 900, bottom: 912, left: 10 });
    expect(focusedWrap(view, { x: 100, y: 950 })).toBeNull();
    expect(focusedWrap(view, null)).toBeNull();
  });

  it("does not focus an unrelated block", () => {
    const { root, unrelated } = build();
    const view = fakeView(root, { top: 160, bottom: 172, left: 100 });
    expect(focusedWrap(view, null)).not.toBe(unrelated);
  });

  it("counts the gutter above a block as part of the block", () => {
    const { root, outer } = build();
    const view = fakeView(root, null); // no caret at all
    expect(focusedWrap(view, { x: 100, y: 90 }), "10px above the container's top edge").toBe(outer);
  });
});

describe("a nested macro has no wrap of its own", () => {
  // `::::columns > :::column > :::note` with the caret in the note: two wraps (the columns and an
  // unrelated tabs block), and the note is a `data-mac-pos` slot.
  const build = () => {
    const root = document.createElement("div");
    const columns = wrap(root, { top: 100, bottom: 300, left: 0, right: 500 });
    const noteSlot = wrap(columns, { top: 150, bottom: 220, left: 20, right: 480 }, "slot");
    const tabs = wrap(root, { top: 400, bottom: 500, left: 0, right: 500 });
    return { root, columns, noteSlot, tabs };
  };
  // While a nested macro is being edited, `mountNestedEditIsland` replaces its slot with the island.
  const buildEditing = () => {
    const root = document.createElement("div");
    const columns = wrap(root, { top: 100, bottom: 300, left: 0, right: 500 });
    const island = wrap(columns, { top: 150, bottom: 220, left: 20, right: 480 }, "cm-lp-slot-edit-island");
    return { root, columns, island };
  };

  it("focuses the island that replaced the slot, not the container", () => {
    const { root, columns, island } = buildEditing();
    const view = fakeView(root, { top: 170, bottom: 182, left: 100 });
    const focus = focusedWrap(view, null);
    expect(focus, "the container must not be focused while its child island holds the caret").not.toBe(columns);
    expect(focus).toBe(island);
  });

  it("focuses the slot, not the container, for a caret in the nested note", () => {
    const { root, columns, noteSlot } = build();
    const view = fakeView(root, { top: 170, bottom: 182, left: 100 });
    const focus = focusedWrap(view, null);
    expect(focus, "the container must not be focused while its child holds the caret").not.toBe(columns);
    expect(focus).toBe(noteSlot);
  });

  it("focuses the container when the caret is in its own area", () => {
    const { root, columns } = build();
    const view = fakeView(root, { top: 260, bottom: 272, left: 100 }); // below the slot, inside columns
    expect(focusedWrap(view, null)).toBe(columns);
  });

  it("focuses the container when hovering its own edge", () => {
    const { root, columns, noteSlot } = build();
    const view = fakeView(root, null);
    expect(focusedWrap(view, { x: 100, y: 280 })).toBe(columns);
    expect(focusedWrap(view, { x: 100, y: 180 })).toBe(noteSlot);
  });

  it("never focuses the unrelated block", () => {
    const { root, tabs } = build();
    const view = fakeView(root, { top: 170, bottom: 182, left: 100 });
    expect(focusedWrap(view, null)).not.toBe(tabs);
  });
});
