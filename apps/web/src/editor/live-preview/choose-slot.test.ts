// Slot choice for affordance chrome. Candidates outside `bounds` are rejected, so bounding a nested
// island by its own scroller would leave only the downward flip onto the block itself. The caller
// passes the outer scroller's rect instead.
import { describe, it, expect } from "vitest";
import { chooseSlot, type Rect } from "./affordance-layout";

// a nested excalidraw inside ::::columns, its pill 19px tall
const PILL = { top: 310, bottom: 329, left: 419, right: 563, width: 144, height: 19 };
const HOST: Rect = { top: 334, bottom: 487, left: 419, right: 734 }; // the block's wrap (315 wide)
const DRAWING: Rect = { top: 340, bottom: 480, left: 505, right: 649 };
const STEP = PILL.height + 3;

const ISLAND_BOUNDS: Rect = { top: 334, bottom: 487, left: 419, right: 734 }; // the island's own scroller
const OUTER_BOUNDS: Rect = { top: 100, bottom: 900, left: 380, right: 900 }; // the page it is drawn on

const rectAt = (dy: number, dx: number) => ({
  top: PILL.top + dy, bottom: PILL.bottom + dy, left: PILL.left + dx, right: PILL.right + dx,
});
const intersects = (a: Rect, b: Rect) =>
  !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

describe("a pill in a nested island is not pushed onto its own block", () => {
  it("the island's own scroller forces the downward flip onto the drawing", () => {
    const slot = chooseSlot({ r: PILL, bounds: ISLAND_BOUNDS, content: HOST, peers: [], step: STEP });
    // +44px down, and the pill lands on the drawing
    expect(slot, "with the island as bounds there is no upward or inline slot").toEqual({ dy: 44, dx: 0 });
    expect(intersects(rectAt(slot!.dy, slot!.dx), DRAWING), "…and that slot is on the drawing").toBe(true);
  });

  it("bounded by the surface it is drawn on, the pill stays off the drawing", () => {
    const slot = chooseSlot({ r: PILL, bounds: OUTER_BOUNDS, content: HOST, peers: [], step: STEP });
    expect(slot, "a slot exists").not.toBeNull();
    expect(intersects(rectAt(slot!.dy, slot!.dx), DRAWING), "the chrome does not sit on its block's content").toBe(false);
    expect(slot!.dy, "goes up, where this chrome lives").toBeLessThanOrEqual(0);
  });

  it("the sideways axis is still reachable when the rows above are genuinely taken", () => {
    // peers on the pill's own row and every upward row, so it has to move
    const peers: Rect[] = [0, 1, 2, 3, 4].map((i) => rectAt(-i * STEP, 0));
    const slot = chooseSlot({ r: PILL, bounds: OUTER_BOUNDS, content: HOST, peers, step: STEP });
    expect(slot, "a slot exists").not.toBeNull();
    expect(slot!.dx, "it moved sideways rather than onto the block").not.toBe(0);
    expect(intersects(rectAt(slot!.dy, slot!.dx), DRAWING)).toBe(false);
  });

  it("keeps the downward flip for a narrow column with no room beside", () => {
    const narrow: Rect = { top: HOST.top, bottom: HOST.bottom, left: PILL.left, right: PILL.right }; // exactly the pill's width
    const peers: Rect[] = [0, 1, 2, 3, 4].map((i) => rectAt(-i * STEP, 0));
    const slot = chooseSlot({ r: PILL, bounds: OUTER_BOUNDS, content: narrow, peers, step: STEP });
    expect(slot, "hiding it would be worse than overlapping").not.toBeNull();
    expect(slot!.dy, "nothing above or beside, so it goes below").toBeGreaterThan(0);
  });

  it("answers null rather than leaving the surface when there is nowhere at all", () => {
    const tiny: Rect = { top: PILL.top, bottom: PILL.bottom, left: PILL.left, right: PILL.right };
    const peers: Rect[] = [rectAt(0, 0)]; // its own row taken, and no room to move anywhere
    expect(chooseSlot({ r: PILL, bounds: tiny, content: null, peers, step: STEP })).toBeNull();
  });
});
