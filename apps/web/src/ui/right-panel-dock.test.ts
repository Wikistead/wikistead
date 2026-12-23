// @vitest-environment happy-dom
// A right panel's open state persists only at lg and up, narrower panels close on navigation, and the
// sheet/overlay/dock class contract holds.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { readPanelOpen, writePanelOpen, canDockPanels, DOCK_PANELS_QUERY } = await import("./right-panel-dock");
const { RightPanel } = await import("./RightPanel");

let lg = false;
let asked: string[] = [];
beforeEach(() => {
  lg = false;
  asked = [];
  localStorage.clear();
  (window as unknown as { matchMedia: typeof window.matchMedia }).matchMedia = ((query: string) => {
    asked.push(query);
    return { matches: lg, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false };
  }) as unknown as typeof window.matchMedia;
});

describe("a panel's open state persists only where it docks", () => {
  it("asks the lg question", () => {
    canDockPanels();
    expect(asked).toEqual([DOCK_PANELS_QUERY]);
    expect(DOCK_PANELS_QUERY).toBe("(min-width: 1024px)");
  });

  it("below lg a stored 'open' is not restored", () => {
    localStorage.setItem("wks.historyOpen", "1");
    expect(readPanelOpen("wks.historyOpen")).toBe(false);
    lg = true;
    expect(readPanelOpen("wks.historyOpen"), "lg+: restored, as before").toBe(true);
  });

  it("does not store opening below lg but always stores closing", () => {
    writePanelOpen("wks.commentsOpen", true);
    expect(localStorage.getItem("wks.commentsOpen")).toBeNull();
    lg = true;
    writePanelOpen("wks.commentsOpen", true);
    expect(localStorage.getItem("wks.commentsOpen")).toBe("1");
    lg = false;
    writePanelOpen("wks.commentsOpen", false);
    expect(localStorage.getItem("wks.commentsOpen")).toBe("0");
  });
});

describe("shows RightPanel as a sheet below md, an overlay md..lg and docked from lg", () => {
  let root: Root | undefined;
  afterEach(() => { act(() => root?.unmount()); document.body.replaceChildren(); });

  it("the class contract the three renderings depend on", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    act(() => { root = createRoot(host); root.render(createElement(RightPanel, { testId: "history-panel", title: "History", onClose: () => {}, children: "x" })); });
    const cls = host.querySelector("[data-testid=history-panel]")!.className.split(/\s+/);
    expect(cls, "phone: the full-screen sheet").toEqual(expect.arrayContaining(["fixed", "inset-x-0", "w-full"]));
    expect(cls, "md..lg: overlays the row's right edge at --panel-w").toEqual(expect.arrayContaining(["md:absolute", "md:right-0", "md:w-[var(--panel-w)]"]));
    expect(cls, "lg+: docks in the flex row").toEqual(expect.arrayContaining(["lg:static", "lg:flex-none"]));
    expect(cls, "the md docking that squeezed the body to 170px is gone").not.toContain("md:static");
  });
});
