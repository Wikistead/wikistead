// Keyboard rules for the @mention list and the comment composer.
import { describe, it, expect } from "vitest";
import { classifyMentionKey, nextMentionIndex, classifyComposerKey } from "./mention-nav";

const key = (k: string, mods: { ctrlKey?: boolean; shiftKey?: boolean } = {}) =>
  classifyMentionKey({ key: k, ctrlKey: !!mods.ctrlKey, shiftKey: !!mods.shiftKey });

describe("which keys the mention list takes", () => {
  it("Ctrl-j / Ctrl-k and the arrows move it, in the same directions", () => {
    expect(key("j", { ctrlKey: true })).toEqual({ action: "move", delta: 1 });
    expect(key("ArrowDown")).toEqual({ action: "move", delta: 1 });
    expect(key("k", { ctrlKey: true })).toEqual({ action: "move", delta: -1 });
    expect(key("ArrowUp")).toEqual({ action: "move", delta: -1 });
  });

  it("a bare j or k is typing, not navigation", () => {
    expect(key("j")).toEqual({ action: "pass" });
    expect(key("k")).toEqual({ action: "pass" });
  });

  it("Enter confirms, but Shift+Enter is still a newline", () => {
    expect(key("Enter")).toEqual({ action: "confirm" });
    expect(key("Enter", { shiftKey: true }), "a multi-line comment stays writable").toEqual({ action: "pass" });
  });

  it("Escape closes", () => {
    expect(key("Escape")).toEqual({ action: "close" });
  });

  it("leaves Tab alone", () => {
    expect(key("Tab")).toEqual({ action: "pass" });
  });

  it("Ctrl-n and Ctrl-p are not used (the browser has them)", () => {
    expect(key("n", { ctrlKey: true })).toEqual({ action: "pass" });
    expect(key("p", { ctrlKey: true })).toEqual({ action: "pass" });
  });
});

describe("where the highlight lands", () => {
  it("wraps at both ends", () => {
    expect(nextMentionIndex(2, 3, 1), "past the last row → the first").toBe(0);
    expect(nextMentionIndex(0, 3, -1), "before the first → the last").toBe(2);
  });

  it("moves one at a time in the middle", () => {
    expect(nextMentionIndex(0, 3, 1)).toBe(1);
    expect(nextMentionIndex(2, 3, -1)).toBe(1);
  });

  it("a list of one stays put rather than going out of range", () => {
    expect(nextMentionIndex(0, 1, 1)).toBe(0);
    expect(nextMentionIndex(0, 1, -1)).toBe(0);
  });

  it("an empty list answers 0 rather than NaN", () => {
    // Possible between a query change and new suggestions arriving.
    expect(nextMentionIndex(3, 0, 1)).toBe(0);
  });
});

// An Enter that confirms an IME conversion must not post.
describe("what Enter does in the comment composer", () => {
  it("posts", () => {
    expect(classifyComposerKey({ key: "Enter", shiftKey: false })).toEqual({ action: "submit" });
  });

  it("breaks the line with Shift", () => {
    expect(classifyComposerKey({ key: "Enter", shiftKey: true })).toEqual({ action: "newline" });
  });

  it("does not post while an IME conversion is being confirmed", () => {
    expect(classifyComposerKey({ key: "Enter", shiftKey: false, isComposing: true })).toEqual({ action: "newline" });
    // Older browsers.
    expect(classifyComposerKey({ key: "Enter", shiftKey: false, keyCode: 229 })).toEqual({ action: "newline" });
  });

  it("posts on the Enter after the conversion is confirmed", () => {
    // compositionend clears the flag, so the next Enter is ordinary.
    expect(classifyComposerKey({ key: "Enter", shiftKey: false, isComposing: false })).toEqual({ action: "submit" });
  });

  it("accepts the modifier a Mac user arrives with", () => {
    expect(classifyComposerKey({ key: "Enter", shiftKey: false, metaKey: true })).toEqual({ action: "submit" });
    expect(classifyComposerKey({ key: "Enter", shiftKey: false, ctrlKey: true })).toEqual({ action: "submit" });
  });

  it("leaves every other key to the textarea", () => {
    for (const key of ["a", "Escape", "ArrowDown", "Tab"]) {
      expect(classifyComposerKey({ key, shiftKey: false }), key).toEqual({ action: "newline" });
    }
  });
});
