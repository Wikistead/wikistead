// @vitest-environment happy-dom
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
// The drawer only renders below md.
vi.mock("./PageControls", () => ({ useMediaQuery: () => true }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: undefined }) }));
vi.mock("../data/apiClient", () => ({ assetUrl: (u: string) => u }));

const { AppShell } = await import("./AppShell");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

describe("mobile drawer focus ring", () => {
  it("focuses the drawer on open and gives it the ring class", () => {
    act(() => {
      root = createRoot(host);
      root.render(
        createElement(
          AppShell,
          {
            sidebar: createElement("div", { "data-testid": "sidebar-content" }, "Sidebar"),
            children: createElement("div", null, "page content"),
          },
        ),
      );
    });
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="sidebar-toggle"]');
    expect(toggle, "the header toggle must render when a sidebar is given").not.toBeNull();
    act(() => { toggle!.click(); });

    const drawer = host.querySelector('[data-testid="mobile-drawer"]');
    expect(drawer, "the drawer must render once toggled open on mobile").not.toBeNull();
    expect(document.activeElement, "opening the drawer must move focus into it (tabIndex=-1, programmatic only)").toBe(drawer);
    const cls = (drawer as HTMLElement).className;
    expect(cls).toContain("outline-none");
    expect(cls, "…but paired with a focus-visible ring, or the suppression has no replacement").toContain("focus-visible:ring-[3px]");
    expect(cls).toContain("focus-visible:ring-ring/50");
  });
});
