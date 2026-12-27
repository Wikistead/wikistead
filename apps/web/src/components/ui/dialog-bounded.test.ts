// @vitest-environment happy-dom
// Dialogs are bounded in dvh and scroll inside, with a sticky close button, so the on-screen
// keyboard cannot push the title and close button off screen.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../../test/i18n-mock"));
const { Dialog, DialogContent, DialogTitle } = await import("./dialog");

let host: HTMLDivElement; let root: Root;
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (props: Record<string, unknown> = {}) => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  act(() => root.render(createElement(Dialog, { open: true }, createElement(DialogContent, props as never, createElement(DialogTitle, null, "T")))));
  return document.body.querySelector('[data-slot="dialog-content"]') as HTMLElement;
};
const cls = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);

describe("dialog bounds", () => {
  it("uses a dvh max-height and overflow-y-auto", () => {
    const c = cls(render());
    expect(c).toContain("overflow-y-auto");
    expect(c.some((x) => /^max-h-\[calc\(100dvh-/.test(x))).toBe(true);
    expect(c.some((x) => /vh/.test(x) && !/dvh/.test(x))).toBe(false);
  });
  it("keeps position=top inside the viewport", () => {
    const c = cls(render({ position: "top" }));
    expect(c.some((x) => /^max-h-\[calc\(90dvh-/.test(x))).toBe(true);
    expect(c.some((x) => /^max-h-\[calc\(100dvh-/.test(x))).toBe(false);
  });
  it("lets a dialog's own max-height override the default", () => {
    const c = cls(render({ className: "flex max-h-[85dvh] flex-col" }));
    expect(c).toContain("max-h-[85dvh]");
    expect(c.some((x) => /^max-h-\[calc\(100dvh-2rem/.test(x))).toBe(false);
  });
  it("puts the close button in a sticky first-child anchor", () => {
    const content = render();
    const anchor = content.querySelector('[data-slot="dialog-close-anchor"]');
    expect(cls(anchor)).toContain("sticky");
    expect(cls(anchor)).toContain("top-0");
    expect(content.firstElementChild).toBe(anchor);
    expect(anchor?.querySelector('[data-slot="dialog-close"]')).not.toBeNull();
  });
  // The corner position itself is layout, which only a real browser computes: these hold its causes.
  it("spans the anchor so the button reaches the corner in a grid and in a flex column", () => {
    const anchor = cls(render({ className: "flex flex-col" }).querySelector('[data-slot="dialog-close-anchor"]'));
    expect(anchor).toContain("w-full");
    expect(anchor).not.toContain("w-0");
  });
  const titlePad = "[&_[data-slot=dialog-title]]:pr-6";
  it("keeps titles out from under the close button", () => {
    expect(cls(render())).toContain(titlePad);
  });
  it("adds no title padding without a close button", () => {
    expect(cls(render({ showCloseButton: false }))).not.toContain(titlePad);
  });
  it("renders no anchor without a close button", () => {
    expect(render({ showCloseButton: false }).querySelector('[data-slot="dialog-close-anchor"]')).toBeNull();
  });
});
