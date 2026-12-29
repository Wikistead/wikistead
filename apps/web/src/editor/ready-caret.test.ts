import { describe, it, expect } from "vitest";
import { placeOfClick, startOfText } from "./ready-caret";

describe("the place of a click made before the text could be edited", () => {
  it("is the same place in the same text", () => expect(placeOfClick({ text: "one\ntwo", pos: 5 }, "one\ntwo")).toBe(5));
  it("moves with the text around it", () => expect(placeOfClick({ text: "one\ntwo", pos: 5 }, "new\none\ntwo\nthree")).toBe(9));
  it("is the end when nothing was shown yet", () => expect(placeOfClick({ text: "", pos: 0 }, "one\ntwo")).toBe(7));
  it("stays inside a text that is shorter", () => expect(placeOfClick({ text: "one\ntwo", pos: 7 }, "one")).toBe(3));
});

describe("the start of the text", () => {
  it("is behind the frontmatter", () => expect(startOfText("---\nicon: x\n---\ntext")).toBe(16));
  it("is the end of a page that is only frontmatter", () => expect(startOfText("---\nicon: x\n---")).toBe(15));
  it("is the top otherwise", () => expect(startOfText("text")).toBe(0));
});
