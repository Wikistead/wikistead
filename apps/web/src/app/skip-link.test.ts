// @vitest-environment happy-dom
// The app shell's skip-to-content link is the first tab stop and moves focus to <main>.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("react-router-dom", () => ({
  useLocation: () => ({ pathname: "/p/1" }),
  Link: (props: { children?: unknown; to: string; [k: string]: unknown }) => createElement("a", { href: props.to }, props.children as never),
}));
vi.mock("./product-name", () => ({ useDocumentTitle: () => {} }));
vi.mock("./ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("./LanguageToggle", () => ({ LanguageToggle: () => null }));
vi.mock("./UserMenu", () => ({ UserMenu: () => null }));
vi.mock("../notifications/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("./BrandLockup", () => ({ TenantBrand: () => null }));
vi.mock("./ScimPendingBanner", () => ({ ScimPendingBanner: () => null }));
vi.mock("./WorkspaceRemovalBanner", () => ({ WorkspaceRemovalBanner: () => null })); // covered by settings/workspace-removal-ui.test.ts
// Mobile layout keeps the drawer closed, so the sidebar is out of the tab order.
vi.mock("./PageControls", () => ({ useMediaQuery: () => true }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: undefined }) }));
vi.mock("../data/apiClient", () => ({ assetUrl: (u: string) => u }));

const { AppShell } = await import("./AppShell");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(AppShell, {
      sidebar: createElement("button", { "data-testid": "sidebar-content" }, "Sidebar"),
      children: createElement("div", null, "page content"),
    }));
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  window.location.hash = "";
});

describe("skip to content", () => {
  it("is the first focusable element of the shell and names the main landmark", () => {
    const focusables = host.querySelectorAll<HTMLElement>("a[href], button, input, [tabindex]:not([tabindex='-1'])");
    const skip = host.querySelector<HTMLAnchorElement>('[data-testid="skip-to-content"]');
    expect(skip, "the link renders").not.toBeNull();
    expect(focusables[0], "skip link should be the first focusable element").toBe(skip);
    expect(skip!.textContent).toBe("nav.skipToContent");
    const main = host.querySelector<HTMLElement>("main");
    expect(main!.id).toBe("main-content");
    expect(skip!.getAttribute("href")).toBe(`#${main!.id}`);
    expect(main!.getAttribute("tabindex"), "main should have tabindex -1").toBe("-1");
  });

  it("following it moves focus into main without adding a history entry", () => {
    const skip = host.querySelector<HTMLAnchorElement>('[data-testid="skip-to-content"]')!;
    skip.focus();
    act(() => { skip.click(); });
    expect(document.activeElement).toBe(host.querySelector("main"));
    expect(window.location.hash).toBe("");
  });
});
