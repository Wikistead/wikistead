// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { treeIndentFor, TREE_INDENT } from "./PageTree";

describe("tree indent", () => {
  it("is unchanged on a fine pointer", () => { for (const l of [0, 1, 5, 9]) expect(treeIndentFor(l, false)).toBe(l * TREE_INDENT); });
  it("is unchanged for shallow levels and compressed for deep ones when compact", () => {
    expect(treeIndentFor(4, true)).toBe(56);
    expect(treeIndentFor(9, true)).toBe(76);
  });
});
