// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));
vi.mock("../data/queries", () => ({
  useSpaceNameSearch: () => ({ data: { spaces: [], hasMore: false }, isError: false, refetch: vi.fn() }),
  useSpacesByName: () => ({ data: { pages: [] }, hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn(), isError: false, refetch: vi.fn() }),
}));

const { SpaceSwitcher } = await import("./SpaceSwitcher");
type Props = Parameters<typeof SpaceSwitcher>[0];

const space = { id: "s1", name: "Alpha", capability: "manage" as const };
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function openWith(extra: Partial<Props> = {}): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host!);
    root.render(createElement(SpaceSwitcher, {
      spaces: [space], currentId: "s1", currentSpace: space, onSelect: vi.fn(), onNewSpace: vi.fn(), ...extra,
    }));
  });
  act(() => { host!.querySelector<HTMLButtonElement>('[data-testid="space-switcher"]')!.click(); });
  return host;
}

const actionIds = (el: HTMLElement) =>
  Array.from(el.querySelectorAll('[data-testid="space-menu"] [cmdk-item]'))
    .map((n) => n.getAttribute("data-testid"))
    .filter((id) => id !== "space-option");

describe("switches, opens settings and creates a space from the space switcher menu", () => {
  it("offers Space settings then New space, and nothing else beside the spaces", () => {
    const onOpenSettings = vi.fn();
    const el = openWith({ onOpenSettings, settingsLabel: "sidebar.spaceSettings" });
    expect(el.querySelectorAll('[data-testid="space-option"]').length).toBe(1);
    expect(actionIds(el)).toEqual(["space-menu-settings", "space-new"]);
    expect(el.querySelector('[data-testid="space-rename"]')).toBeNull();
    expect(el.querySelector('[data-testid="space-import"]')).toBeNull();
    expect(el.querySelector('[data-testid="space-export"]')).toBeNull();
  });

  it("Space settings calls the caller's navigator, closes the menu, and names the tab it opens", () => {
    const onOpenSettings = vi.fn();
    const el = openWith({ onOpenSettings, settingsLabel: "moderation.title" });
    const item = el.querySelector<HTMLElement>('[data-testid="space-menu-settings"]')!;
    expect(item.textContent).toContain("moderation.title");
    act(() => { item.click(); });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-testid="space-menu"]'), "the menu stayed open over the settings screen").toBeNull();
  });

  it("no settings entry when the caller can reach no settings tab", () => {
    const el = openWith({});
    expect(el.querySelector('[data-testid="space-menu-settings"]')).toBeNull();
  });

  it("export appears only as the fallback the caller passes, after settings", () => {
    const onExportSpace = vi.fn();
    const el = openWith({ onExportSpace });
    expect(actionIds(el)).toEqual(["space-export", "space-new"]);
    act(() => { el.querySelector<HTMLElement>('[data-testid="space-export"]')!.click(); });
    expect(onExportSpace).toHaveBeenCalledTimes(1);
  });
});
