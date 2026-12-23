// @vitest-environment happy-dom
// SettingsShell is an `h-full` grid. With implicit rows the mobile top bar would stretch to share the
// leftover height. `auto minmax(0,1fr)` keeps it at content height. happy-dom has no layout, so this
// checks the class.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SettingsShell } = await import("./SettingsShell");

let host: HTMLDivElement;
let root: Root;
let mockMatches = false;

beforeEach(() => {
  mockMatches = false;
  (window as unknown as { matchMedia: typeof window.matchMedia }).matchMedia = ((query: string) => ({
    matches: mockMatches,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

const TABS = [{ key: "one", label: "Tab One", to: "/settings/one" }];

function renderShell() {
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: ["/settings/one"] },
      createElement(SettingsShell, { title: "Settings", tabs: TABS, children: createElement("div", null, "body") })));
  });
}

describe("the settings shell's phone layout gives its top bar only its own height", () => {
  it("declares the grid rows on mobile so the bar is not stretched by leftover height", () => {
    mockMatches = true;
    renderShell();
    const shell = host.querySelector('[data-testid="settings-shell"]');
    expect(shell, "the shell renders").not.toBeNull();
    expect(shell!.className, "auto/1fr row template")
      .toContain("grid-rows-[auto_minmax(0,1fr)]");
  });

  it("applies the rail column layout on desktop with no row template", () => {
    mockMatches = false;
    renderShell();
    const shell = host.querySelector('[data-testid="settings-shell"]');
    expect(shell!.className).not.toContain("grid-rows-");
    expect(shell!.className, "two-column rail layout").toContain("grid-cols-[var(--rail-w)_1fr]");
  });
});
