// ChipInput: keyboard entry and removal of chips, and a half-typed value is never dropped.
// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { createElement, act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChipInput, addChips, splitChipText } from "./ChipInput";

let host: HTMLDivElement;
let root: Root;
let latest: string[] = [];
function Harness({ initial }: { initial: string[] }) {
  const [v, setV] = useState(initial);
  latest = v;
  return createElement(ChipInput, {
    value: v, onChange: setV, testId: "chips", listLabel: "Allowed groups",
    chipRemoveLabel: (c: string) => `Remove ${c}`, id: "chips-input", "aria-describedby": "chips-hint",
  });
}
function draw(initial: string[] = []) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(Harness, { initial })); });
  return host.querySelector('[data-testid="chips"]') as HTMLInputElement;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); });

// React tracks an input's value through its own setter. Set it the way the DOM would, then fire input.
function type(input: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { setter.call(input, text); input.dispatchEvent(new Event("input", { bubbles: true })); });
}
const key = (input: HTMLInputElement, k: string) =>
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });

describe("splitChipText / addChips", () => {
  it("trims, drops empties and duplicates", () => {
    expect(splitChipText(" a, ,b ,, c ")).toEqual(["a", "b", "c"]);
    expect(addChips(["a"], "a, b, a")).toEqual(["a", "b"]);
  });
});

describe("ChipInput", () => {
  it("commits on Enter and on a comma", () => {
    const input = draw();
    type(input, "engineering");
    key(input, "Enter");
    type(input, "admins");
    key(input, ",");
    expect(latest).toEqual(["engineering", "admins"]);
    expect(input.value, "the field clears after each commit").toBe("");
  });

  it("splits a pasted list on commas and on newlines", () => {
    const input = draw(["a"]);
    const paste = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "b\nc\r\nd, e" } });
    act(() => { input.dispatchEvent(paste); });
    expect(latest).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("moves focus to the next chip after a removal, and to the field after the last one", () => {
    draw(["a", "b"]);
    const removeButtons = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chips-chip-remove"]'));
    act(() => { removeButtons()[0]!.focus(); removeButtons()[0]!.click(); });
    expect(latest).toEqual(["b"]);
    expect(document.activeElement, "focus lands on the chip that took its place").toBe(removeButtons()[0]);
    act(() => { removeButtons()[0]!.click(); });
    expect(latest).toEqual([]);
    expect(document.activeElement, "with no chips left, focus returns to the field").toBe(host.querySelector('[data-testid="chips"]'));
  });

  it("removes the last chip with Backspace in an empty field", () => {
    const input = draw(["a", "b"]);
    key(input, "Backspace");
    expect(latest).toEqual(["a"]);
  });

  it("commits a half-typed value when the field loses focus", () => {
    const input = draw(["a"]);
    type(input, "b");
    act(() => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(latest).toEqual(["a", "b"]);
  });

  it("gives every chip a named remove button that removes only that chip", () => {
    draw(["a", "b", "c"]);
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="chips-chip-remove"]'));
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Remove a", "Remove b", "Remove c"]);
    act(() => { buttons[1]!.click(); });
    expect(latest).toEqual(["a", "c"]);
    expect(host.querySelector("ul")!.getAttribute("aria-label")).toBe("Allowed groups");
  });

  it("puts the field's id and description on the text input, for SettingsField's label", () => {
    const input = draw();
    expect(input.id).toBe("chips-input");
    expect(input.getAttribute("aria-describedby")).toBe("chips-hint");
  });
});
