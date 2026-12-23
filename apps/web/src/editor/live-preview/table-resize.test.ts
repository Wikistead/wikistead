import { describe, it, expect } from "vitest";
import { uniformResizeSize } from "./table-edit";

// Multi-select column/row resize: the selected columns take a uniform size and the block's dragged
// edge lands on the pointer.
describe("uniformResizeSize", () => {
  const MIN = 40;
  const INF = Infinity;

  it("moves a single column's edge to the pointer", () => {
    // block starts at x=100, so a pointer at 260 makes the one column 160 wide (right edge 260).
    expect(uniformResizeSize(260, 100, 1, MIN, INF)).toBe(160);
  });

  it("equalises several columns and puts the dragged edge on the pointer", () => {
    // Example: A/B/C selected (was 100/50/150, block from x=0), drag the right edge to x=540.
    // Each column becomes 540/3 = 180 (uniform), and the block's right edge = blockStart + 3*180 = 540 = pointer.
    const per = uniformResizeSize(540, 0, 3, MIN, INF);
    expect(per).toBe(180);
    expect(0 + 3 * per).toBe(540); // dragged edge tracks the pointer
  });

  it("accounts for a non-zero block start", () => {
    // block of 2 columns starting at x=120. Pointer at 320 gives per = (320-120)/2 = 100 and a right edge of 320.
    const per = uniformResizeSize(320, 120, 2, MIN, INF);
    expect(per).toBe(100);
    expect(120 + 2 * per).toBe(320);
  });

  it("clamps each column to the minimum width when dragged too far left", () => {
    expect(uniformResizeSize(50, 0, 3, MIN, INF)).toBe(MIN); // (50/3≈17) → floored to the 40 min
  });

  it("caps the block total at maxBlock so the table fits the visible width", () => {
    // maxBlock = 300 across 3 columns → each capped at floor(300/3)=100 even though the pointer wants more.
    expect(uniformResizeSize(900, 0, 3, MIN, 300)).toBe(100);
  });
});
