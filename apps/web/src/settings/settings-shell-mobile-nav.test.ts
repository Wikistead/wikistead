// @vitest-environment happy-dom
// Below md the settings nav rail becomes a top bar and an off-canvas drawer. Driven through a mocked
// `matchMedia`; checks which nodes exist at each width. Real layout is not measured.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
// The drawer lingers through its own exit animation.
import { DRAWER_EXIT_MS } from "../ui/use-drawer-presence";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SettingsShell } = await import("./SettingsShell");

let host: HTMLDivElement;
let root: Root;
let mockMatches = false;

// happy-dom has no `matchMedia`. `useMediaQuery` reads `.matches` on mount, so setting `mockMatches`
// before render drives both branches.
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

const TABS = [{ key: "one", label: "Tab One", to: "/settings/one" }, { key: "two", label: "Tab Two", to: "/settings/two" }];

function renderShell() {
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: ["/settings/one"] },
      createElement(SettingsShell, { title: "Settings", tabs: TABS, children: createElement("div", { "data-testid": "shell-body" }, "body") })));
  });
}

describe("SettingsShell reflows the nav rail below md", () => {
  it("renders the docked rail on desktop with no mobile toggle bar", () => {
    mockMatches = false;
    renderShell();
    expect(host.querySelector('[data-testid="settings-tab-one"]'), "the rail's tabs render unconditionally on desktop").not.toBeNull();
    expect(host.querySelector('[data-testid="settings-mobile-bar"]'), "no mobile bar on desktop").toBeNull();
    expect(host.querySelector('[data-testid="settings-nav-toggle"]'), "no mobile toggle on desktop").toBeNull();
    const shell = host.querySelector('[data-testid="settings-shell"]');
    expect(shell?.getAttribute("data-mobile-nav"), "the shell records which layout it picked").toBe("false");
  });

  it("opens the rail from the toggle on mobile and closes it via the scrim", async () => {
    mockMatches = true;
    renderShell();
    const shell = host.querySelector('[data-testid="settings-shell"]');
    expect(shell?.getAttribute("data-mobile-nav"), "the shell records which layout it picked").toBe("true");
    expect(host.querySelector('[data-testid="settings-mobile-bar"]'), "the mobile bar replaces the docked rail").not.toBeNull();
    expect(host.querySelector('[data-testid="settings-tab-one"]'), "tabs are not in the DOM until the drawer opens").toBeNull();

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="settings-nav-toggle"]');
    expect(toggle, "the toggle button must render").not.toBeNull();
    act(() => { toggle!.click(); });

    expect(host.querySelector('[data-testid="settings-mobile-nav"]'), "the off-canvas drawer opens").not.toBeNull();
    expect(host.querySelector('[data-testid="settings-tab-one"]'), "the tabs are reachable once the drawer is open").not.toBeNull();
    expect(host.querySelector('[data-testid="settings-tab-two"]'), "both tabs render inside the drawer").not.toBeNull();

    const scrim = host.querySelector<HTMLDivElement>('[data-testid="settings-nav-scrim"]');
    expect(scrim, "a scrim closes the drawer, same as AppShell's own mobile sidebar").not.toBeNull();
    act(() => { scrim!.click(); });
    // The drawer stays mounted with data-state="closed" for its exit animation, then unmounts.
    const closingDrawer = host.querySelector('[data-testid="settings-mobile-nav"]');
    expect(closingDrawer, "the drawer stays mounted through its own exit animation").not.toBeNull();
    expect(closingDrawer?.getAttribute("data-state"), "the exit CSS keys off data-state=closed").toBe("closed");
    await act(async () => { await new Promise((r) => setTimeout(r, DRAWER_EXIT_MS + 20)); });
    expect(host.querySelector('[data-testid="settings-mobile-nav"]'), "the drawer unmounts once its exit animation has had time to finish").toBeNull();
  });

  it("renders the content pane on mobile whether or not the drawer is open", () => {

    mockMatches = true;
    renderShell();
    expect(host.querySelector('[data-testid="shell-body"]'), "the settings content itself is unaffected by the nav reflow").not.toBeNull();
  });
});
