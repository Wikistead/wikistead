import { describe, it, expect } from "vitest";
import { resolvePresenceBlocks } from "./macro-presence-overlay";

// Mapping of modal-editing and remote-caret presence onto macro blocks, with deduplication.
describe("resolvePresenceBlocks (presence fold)", () => {
  const blocks = [{ from: 10, to: 40 }, { from: 60, to: 90 }];

  it("maps a modal peer by its anchor to the block whose `from` equals it", () => {
    const out = resolvePresenceBlocks([{ anchor: "10", name: "Ann", color: "#f00" }], [], blocks);
    expect([...out.keys()]).toEqual([10]);
    expect(out.get(10)).toEqual([{ name: "Ann", color: "#f00", key: "Ann:#f00" }]);
  });

  it("maps a remote caret to the block whose range contains its head", () => {
    const out = resolvePresenceBlocks([], [{ head: 72, name: "Bob", color: "#0f0", picture: null }], blocks);
    expect(out.get(60)).toEqual([{ name: "Bob", color: "#0f0", picture: null, key: "Bob:#0f0" }]);
  });

  it("dedupes a peer present through both sources in the same block", () => {
    const out = resolvePresenceBlocks(
      [{ anchor: "10", name: "Ann", color: "#f00" }],
      [{ head: 20, name: "Ann", color: "#f00", picture: null }], // Ann also has a caret in block 10
      blocks,
    );
    expect(out.get(10)).toHaveLength(1); // deduped by name:color
  });

  it("keeps two different peers in the same block", () => {
    const out = resolvePresenceBlocks(
      [],
      [
        { head: 15, name: "Ann", color: "#f00", picture: null },
        { head: 30, name: "Bob", color: "#0f0", picture: null },
      ],
      blocks,
    );
    expect(out.get(10)).toHaveLength(2);
  });

  it("drops a caret or anchor that lands in no block", () => {
    const out = resolvePresenceBlocks(
      [{ anchor: "999", name: "X", color: "#00f" }],
      [{ head: 50, name: "Y", color: "#000", picture: null }], // 50 is between blocks
      blocks,
    );
    expect(out.size).toBe(0);
  });

  it("maps a modal anchor inside a block, not only at its start", () => {
    const out = resolvePresenceBlocks([{ anchor: "25", name: "Ann", color: "#f00" }], [], blocks);
    expect(out.get(10)).toHaveLength(1); // 25 ∈ [10,40] → block 10
  });
});
