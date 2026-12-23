// @vitest-environment happy-dom
// On a phone, the settings nav toggle and title go into the app header's lead slot instead of a second
// 40px bar. Rendered through the real AppShell.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: undefined }) }));
vi.mock("../app/product-name", () => ({ useDocumentTitle: () => {} }));
vi.mock("../app/UserMenu", () => ({ UserMenu: () => null }));
vi.mock("../app/LanguageToggle", () => ({ LanguageToggle: () => null }));
vi.mock("../app/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("../notifications/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("../app/ScimPendingBanner", () => ({ ScimPendingBanner: () => null }));
vi.mock("../app/WorkspaceRemovalBanner", () => ({ WorkspaceRemovalBanner: () => null }));

const { AppShell } = await import("../app/AppShell");
const { SettingsShell } = await import("./SettingsShell");

let phone = true;
let root: Root | undefined;
let host: HTMLDivElement;
beforeEach(() => {
  phone = true;
  (window as unknown as { matchMedia: typeof window.matchMedia }).matchMedia = ((query: string) => ({
    // The shells only query "(max-width: 767px)".
    matches: query.includes("max-width") ? phone : !phone, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const TABS = [{ key: "one", label: "Tab One", to: "/admin/one" }];
function renderAdmin() {
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: ["/admin/one"] },
      createElement(AppShell, { onLogout: () => {}, children:
        createElement(SettingsShell, { title: "Workspace admin", tabs: TABS, children: createElement("div", null, "body") }) })));
  });
}

describe("settings top bar on a phone", () => {
  it("puts the nav toggle and title in the app header", () => {
    renderAdmin();
    const header = host.querySelector("header")!;
    const toggle = host.querySelector('[data-testid="settings-nav-toggle"]');
    expect(toggle, "the toggle renders").not.toBeNull();
    expect(header.contains(toggle), "inside the app header row").toBe(true);
    expect(header.textContent).toContain("Workspace admin");
    expect(host.querySelector('[data-testid="settings-mobile-bar"]'), "no bar of its own under the header").toBeNull();
    const shell = host.querySelector('[data-testid="settings-shell"]')!;
    expect(shell.className, "single grid row").toContain("grid-rows-[minmax(0,1fr)]");
    expect(shell.className).not.toContain("grid-rows-[auto_minmax(0,1fr)]");
  });

  it("opens the nav drawer from the header toggle", () => {
    renderAdmin();
    act(() => { host.querySelector<HTMLButtonElement>('[data-testid="settings-nav-toggle"]')!.click(); });
    expect(document.querySelector('[data-testid="settings-mobile-nav"]')).not.toBeNull();
  });

  it("hides the brand only while the lead slot is filled", () => {
    renderAdmin();
    const header = host.querySelector("header")!;
    expect(header.className).toContain("max-md:[&:has([data-header-lead]:not(:empty))_[data-header-brand]]:hidden");
    expect(host.querySelector("[data-header-brand]"), "the brand is marked for that rule").not.toBeNull();
    const slot = host.querySelector("[data-header-lead]")!;
    expect(slot.childElementCount, "filled").toBeGreaterThan(0);
  });

  it("on desktop docks the rail and leaves the header slot empty", () => {
    phone = false;
    renderAdmin();
    expect(host.querySelector("header")!.contains(host.querySelector('[data-testid="settings-nav-toggle"]'))).toBe(false);
    expect(host.querySelector("[data-header-lead]")!.childElementCount).toBe(0);
    expect(host.querySelector('[data-testid="settings-tab-one"]'), "docked rail").not.toBeNull();
  });
});
