// @vitest-environment happy-dom
//
// While the space is resolving (`pending`), the switcher label shows a skeleton. "No space" would be wrong.
// The menu stays closed, so cmdk's tree never mounts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));
vi.mock("../data/queries", () => ({
  useSpaceNameSearch: () => ({ data: undefined, status: "success" }),
  useSpacesByName: () => ({ data: undefined, hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn() }),
}));

const { SpaceSwitcher } = await import("./SpaceSwitcher");

afterEach(() => {
  vi.clearAllMocks();
});

function renderSwitcher(props: Partial<Parameters<typeof SpaceSwitcher>[0]> = {}): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  let root!: Root;
  const base: Parameters<typeof SpaceSwitcher>[0] = {
    spaces: [],
    currentId: undefined,
    currentSpace: undefined,
    onSelect: vi.fn(),
    onNewSpace: vi.fn(),
  };
  act(() => {
    root = createRoot(container);
    root.render(createElement(SpaceSwitcher, { ...base, ...props }));
  });
  return { container, root };
}

describe("labels the SpaceSwitcher while pending", () => {
  it('renders the skeleton and never "No space" while the space is still resolving', () => {
    const { container } = renderSwitcher({ pending: true, currentSpace: undefined });
    expect(container.querySelector('[data-testid="space-switcher-pending"]'), "the skeleton must render while pending").not.toBeNull();
    expect(container.textContent, 'must never flash "No space" while the space is still unknown').not.toContain("sidebar.noSpace");
  });

  it("shows the noSpace label when not pending and there is no current space", () => {

    const { container } = renderSwitcher({ pending: false, currentSpace: undefined });
    expect(container.querySelector('[data-testid="space-switcher-pending"]')).toBeNull();
    expect(container.textContent).toContain("sidebar.noSpace");
  });

  it("renders a resolved current space's name instead of the skeleton", () => {
    const { container } = renderSwitcher({ pending: false, currentSpace: { id: "s1", name: "Alpha" }, currentId: "s1" });
    expect(container.querySelector('[data-testid="space-switcher-pending"]')).toBeNull();
    expect(container.textContent).toContain("Alpha");
  });
});
