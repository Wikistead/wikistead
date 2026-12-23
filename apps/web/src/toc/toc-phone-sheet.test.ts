// @vitest-environment happy-dom
// Below md the TOC has no scroll-peek overlay: the button opens a sheet, and picking a heading jumps
// there and closes it. Landing is checked in tests/e2e/specs/mobile-page-layout.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { TocChrome } = await import("./TocChrome");
const { useTocToggle } = await import("./useTocToggle");

const HEADINGS = [1, 2, 3].map((i) => ({ level: 2, text: `Section ${i}`, from: i * 100, slug: `section-${i}` }));

let root: Root | undefined;
let host: HTMLDivElement;
function render(el: ReturnType<typeof createElement>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(el); });
}
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren(); });

function scrollFeed() {
  const fns = new Set<() => void>();
  return { subscribe: (fn: () => void) => { fns.add(fn); return () => { fns.delete(fn); }; }, fire: () => fns.forEach((f) => f()) };
}

describe("TocChrome on a phone", () => {
  it("draws no overlay while scrolling", () => {
    const feed = scrollFeed();
    render(createElement(TocChrome, { headings: HEADINGS, activeFrom: null, depth: 3, onJump: () => {}, subscribeScroll: feed.subscribe, isWide: false, tocOn: true, phone: true }));
    act(() => feed.fire());
    expect(document.querySelector("[data-testid=toc][data-variant=overlay]")).toBeNull();
    expect(document.querySelector("[data-testid=toc-sheet]"), "closed until asked for").toBeNull();
  });

  it("draws the narrow-desktop overlay without `phone`", () => {
    const feed = scrollFeed();
    render(createElement(TocChrome, { headings: HEADINGS, activeFrom: null, depth: 3, onJump: () => {}, subscribeScroll: feed.subscribe, isWide: false, tocOn: true }));
    expect(document.querySelector("[data-testid=toc][data-variant=overlay]")).not.toBeNull();
  });

  it("lists the headings in a sheet and closes it on a pick", () => {
    const onJump = vi.fn();
    const onOpenChange = vi.fn();
    render(createElement(TocChrome, { headings: HEADINGS, activeFrom: null, depth: 3, onJump, isWide: false, tocOn: false, phone: true, sheetOpen: true, onSheetOpenChange: onOpenChange }));
    const sheet = document.querySelector("[data-testid=toc-sheet]");
    expect(sheet, "shown even with the rail preference off: the button is an explicit request").not.toBeNull();
    const items = sheet!.querySelectorAll<HTMLButtonElement>("[data-testid=toc-item]");
    expect(items).toHaveLength(3);
    act(() => { items[1]!.click(); });
    expect(onJump).toHaveBeenCalledWith(200);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("useTocToggle", () => {
  function Probe({ phone, setOn }: { phone: boolean; setOn: (v: boolean) => void }) {
    const [on] = useState(true);
    const tt = useTocToggle(on, setOn, phone);
    return createElement("button", { "data-testid": "probe", "aria-pressed": String(tt.pressed), "data-sheet": String(tt.sheetOpen), onClick: tt.toggle });
  }

  it("opens and closes the sheet from the phone button without writing the stored preference", () => {
    const setOn = vi.fn();
    render(createElement(Probe, { phone: true, setOn }));
    const btn = () => host.querySelector<HTMLButtonElement>("[data-testid=probe]")!;
    expect(btn().getAttribute("aria-pressed"), "pressed reflects the sheet, not the rail preference").toBe("false");
    act(() => btn().click());
    expect(btn().getAttribute("data-sheet")).toBe("true");
    expect(btn().getAttribute("aria-pressed")).toBe("true");
    act(() => btn().click());
    expect(btn().getAttribute("data-sheet")).toBe("false");
    expect(setOn).not.toHaveBeenCalled();
  });

  it("flips the stored rail preference from the button on wider screens", () => {

    const setOn = vi.fn();
    render(createElement(Probe, { phone: false, setOn }));
    const btn = host.querySelector<HTMLButtonElement>("[data-testid=probe]")!;
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    act(() => btn.click());
    expect(setOn).toHaveBeenCalledWith(false);
    expect(btn.getAttribute("data-sheet")).toBe("false");
  });
});
