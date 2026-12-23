// @vitest-environment happy-dom
// Home and pinned rows are keyboard-reachable and activatable.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Pin } from "../data/queries";

interface QueryLike<T> { status: "pending" | "success" | "error"; data: T | undefined; isLoading?: boolean; isError?: boolean; isPending?: boolean; refetch?: () => void }

const noopQuery = <T,>(data: T): QueryLike<T> => ({ status: "success", data, isLoading: false, isError: false, isPending: false, refetch: vi.fn() });

const navigateMock = vi.fn();
vi.mock("./WorkspaceSwitcher", () => ({ WorkspaceSwitcher: () => null }));
vi.mock("react-router-dom", () => ({
  useParams: () => ({ pageId: "p1" }),
  useNavigate: () => navigateMock,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ activeSpaceId: null, setActiveSpaceId: vi.fn() }) }));

const pagePins: Pin[] = [
  { id: "pin-1", resourceType: "page", resourceId: "page-a", title: "Pinned A", position: 0 },
];

vi.mock("../data/queries", () => ({
  useSpacesPage: () => noopQuery({ spaces: [{ id: "space-page", name: "Space Page" }], hasMore: false }),
  useResolvedSpaces: () => noopQuery({}),
  usePins: () => noopQuery(pagePins),
  usePage: () => ({ status: "success", data: { spaceId: "space-page" }, isPending: false }),
  useCreateSpace: () => ({ mutate: vi.fn(), isPending: false }),
  useMyCapabilities: () => noopQuery({ canCreateSpaces: true }),
  useRenameSpace: () => ({ mutate: vi.fn() }),
  useCreatePage: () => ({ mutate: vi.fn() }),
  useRenamePage: () => ({ mutate: vi.fn() }),
  useDeletePage: () => ({ mutate: vi.fn() }),
  useRestorePage: () => ({ mutate: vi.fn() }),
  useDirectDeletePage: () => ({ mutate: vi.fn() }),
  useMovePage: () => ({ mutate: vi.fn() }),
  useCreatePin: () => ({ mutate: vi.fn() }),
  useDeletePin: () => ({ mutate: vi.fn() }),
  useReorderPins: () => ({ mutate: vi.fn() }),
}));
vi.mock("./lazy-tree", () => ({
  useLazyPageTree: () => ({
    paint: { isLoading: false, isError: false, refetch: vi.fn() },
    byParent: new Map(),
    placeholdersError: null,
    expand: vi.fn(),
    collapse: vi.fn(),
    loadMore: vi.fn(),
    loadMorePlaceholders: vi.fn(),
  }),
  buildLazyNodes: () => [],
  afterIdForMove: () => null,
}));
vi.mock("./scroll-to-selection", () => ({ visibleBranchPages: () => [] }));
vi.mock("./PageTree", () => ({ PageTree: () => createElement("div", { "data-testid": "page-tree" }) }));
vi.mock("./SpaceSwitcher", () => ({ SpaceSwitcher: () => createElement("div", { "data-testid": "space-switcher" }) }));
vi.mock("./NewPageButton", () => ({ NewPageButton: () => null, NewPageSplitButton: () => null }));
vi.mock("./TemplatePickerDialog", () => ({ TemplatePickerDialog: () => null }));
vi.mock("../ui/dialogs", () => ({ RenameDialog: () => null, ConfirmDialog: () => null }));
vi.mock("../ui/ShareDialog", () => ({ ShareDialog: () => null }));
vi.mock("../app/DeleteBacklinkWarning", () => ({ DeleteBacklinkWarning: () => null }));
vi.mock("../data/exportApi", () => ({ downloadSpaceExport: vi.fn() }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));
vi.mock("../settings/space-tabs", () => ({ landingSpaceTab: () => null, reachableSpaceTabs: () => [] }));
vi.mock("./SidebarFooter", () => ({ SidebarFooter: () => null }));
vi.mock("./MovePageDialog", () => ({ MovePageDialog: () => null }));

const { Sidebar } = await import("./Sidebar");

afterEach(() => {
  vi.clearAllMocks();
});

function renderSidebar(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  let root!: Root;
  act(() => {
    root = createRoot(container);
    root.render(createElement(Sidebar));
  });
  return { container, root };
}

function enterKey(el: Element) {
  act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
}

function spaceKey(el: Element) {
  act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
}

describe("Sidebar rows are keyboard-reachable and activatable", () => {
  it("the Home row is a real <button>", () => {
    const { container } = renderSidebar();
    const home = container.querySelector('[data-testid="sidebar-home"]');
    expect(home, "the Home row must render").not.toBeNull();
    expect(home!.tagName, "a real button carries Enter/Space activation for free").toBe("BUTTON");
    expect(home!.getAttribute("type")).toBe("button");
  });

  it("the pinned-page row has role=button and tabIndex=0", () => {
    const { container } = renderSidebar();
    const pin = container.querySelector('[data-testid="pinned-page"]');
    expect(pin, "the pinned-page row must render").not.toBeNull();
    expect(pin!.getAttribute("role")).toBe("button");
    expect(pin!.getAttribute("tabindex")).toBe("0");
  });

  it("Enter on the pinned-page row navigates to that page", () => {
    const { container } = renderSidebar();
    const pin = container.querySelector('[data-testid="pinned-page"]')!;
    enterKey(pin);
    expect(navigateMock).toHaveBeenCalledWith("/p/page-a");
  });

  it("Space on the pinned-page row also navigates", () => {
    const { container } = renderSidebar();
    const pin = container.querySelector('[data-testid="pinned-page"]')!;
    spaceKey(pin);
    expect(navigateMock).toHaveBeenCalledWith("/p/page-a");
  });

  it("other keys such as Tab do not navigate", () => {

    const { container } = renderSidebar();
    const pin = container.querySelector('[data-testid="pinned-page"]')!;
    act(() => { pin.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(navigateMock).not.toHaveBeenCalled();
  });
});
