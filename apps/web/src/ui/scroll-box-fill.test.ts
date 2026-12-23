// A page-level list box reaches the bottom of the screen when nothing follows it, and keeps its fixed
// cap otherwise.
import { describe, it, expect } from "vitest";
import { fillMaxHeight, FOLLOW_TOLERANCE_PX } from "./ScrollBox";

const CAP = 416;

describe("fillMaxHeight", () => {
  it("reaches the bottom of the scroller when nothing follows, leaving the trailing padding", () => {
    // 1080 tall scroller, box at 168, 32px bottom padding → 880
    expect(fillMaxHeight({ viewport: 1080, top: 168, trailing: 32, following: 0, cap: CAP })).toBe(880);
  });

  it("a short line below still lets the box grow", () => {
    expect(fillMaxHeight({ viewport: 1080, top: 168, trailing: 32 + 40, following: 40, cap: CAP })).toBe(840);
  });

  it("keeps the fixed cap (null = no override) when other settings follow", () => {
    expect(fillMaxHeight({ viewport: 1080, top: 168, trailing: 200, following: FOLLOW_TOLERANCE_PX + 1, cap: CAP })).toBeNull();
  });

  it("a short window never shrinks the box below the cap", () => {
    expect(fillMaxHeight({ viewport: 600, top: 300, trailing: 32, following: 0, cap: CAP })).toBeNull();
  });

  it("ignores the box's own height, so re-measuring cannot loop", () => {
    const a = fillMaxHeight({ viewport: 900, top: 100, trailing: 24, following: 0, cap: CAP });
    expect(fillMaxHeight({ viewport: 900, top: 100, trailing: 24, following: 0, cap: CAP })).toBe(a);
  });
});
