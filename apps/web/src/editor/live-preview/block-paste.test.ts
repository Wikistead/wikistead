import { describe, it, expect } from "vitest";
import { completeBlockChunk, blockPasteInsert } from "./block-paste";

// Block-paste decisions: what counts as a complete block chunk, and where it lands for each caret
// position. The keyboard gesture itself is covered by an e2e spec.

const MERMAID = "```mermaid\ngraph TD; A-->B;\n```";
const NOTE = ":::note[Label]\ncallout body\n:::";
const TABS = "::::tabs\n:::tab[One]\none\n:::\n::::";

describe("completeBlockChunk", () => {
  it("accepts a complete fence, directive, and container chunk (trailing newline stripped)", () => {
    expect(completeBlockChunk(MERMAID + "\n")).toBe(MERMAID);
    expect(completeBlockChunk(NOTE)).toBe(NOTE);
    expect(completeBlockChunk(TABS)).toBe(TABS);
    expect(completeBlockChunk("~~~js\nx\n~~~")).toBe("~~~js\nx\n~~~");
  });
  it("rejects prose, fragments and single lines", () => {
    expect(completeBlockChunk("plain text")).toBeNull();
    expect(completeBlockChunk("two\nlines of prose")).toBeNull();
    expect(completeBlockChunk("```mermaid\ngraph TD;")).toBeNull(); // open, no close
    expect(completeBlockChunk(":::note\nbody")).toBeNull();
    expect(completeBlockChunk("````x\ny\n```")).toBeNull(); // close shorter than the opener
    expect(completeBlockChunk("text before\n```js\nx\n```")).toBeNull(); // not the whole chunk
    expect(completeBlockChunk("")).toBeNull();
  });
});

describe("blockPasteInsert", () => {
  const line = { from: 20, to: 30 };
  it("pastes after the block under the caret and moves the caret past it", () => {
    // caret at 18, inside the "```mermaid" marker line [17,27] of a block [17,45]
    const r = blockPasteInsert(MERMAID, 18, { from: 17, to: 27 }, { fromLineFrom: 17, toLineTo: 45 });
    expect(r).toEqual({ at: 45, insert: "\n" + MERMAID, cursor: 45 + MERMAID.length + 2 });
  });
  it("pastes before the block when the caret is at its start", () => {
    const r = blockPasteInsert(MERMAID, 17, { from: 17, to: 27 }, { fromLineFrom: 17, toLineTo: 45 });
    expect(r).toEqual({ at: 17, insert: MERMAID + "\n", cursor: 16 });
  });
  it("pastes in place on an empty line", () => {
    expect(blockPasteInsert(NOTE, 16, { from: 16, to: 16 }, null)).toEqual({ at: 16, insert: NOTE, cursor: 16 + NOTE.length + 1 });
  });
  it("pastes above a text line when the caret is at its start", () => {
    expect(blockPasteInsert(NOTE, 20, line, null)).toEqual({ at: 20, insert: NOTE + "\n", cursor: 20 + NOTE.length + 1 });
  });
  it("pastes below a text line when the caret is mid-line or at the end", () => {
    expect(blockPasteInsert(NOTE, 25, line, null)).toEqual({ at: 30, insert: "\n" + NOTE, cursor: 30 + NOTE.length + 2 });
    expect(blockPasteInsert(NOTE, 30, line, null)).toEqual({ at: 30, insert: "\n" + NOTE, cursor: 30 + NOTE.length + 2 });
  });
});
