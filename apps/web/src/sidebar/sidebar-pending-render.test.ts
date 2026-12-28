// @vitest-environment happy-dom
// Sidebar's rendering while `current` is pending.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

interface QueryLike<T> { status: "pending" | "success" | "error"; data: T | undefined; isLoading?: boolean; isError?: boolean; isPending?: boolean; refetch?: () => void; }

let pageQState: QueryLike<{ spaceId: string }>;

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
// No stored preference, so the space is derived from the page.
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ activeSpaceId: null, setActiveSpaceId: vi.fn() }) }));
const who = vi.hoisted(() => ({ canCreate: true, spaces: [{ id: "space-zero", name: "Space Zero" }] }));
vi.mock("../data/queries", () => ({
  useSpacesPage: () => noopQuery({ spaces: who.spaces, hasMore: false }),
  useResolvedSpaces: () => noopQuery({}),
  usePins: () => noopQuery([]),
  usePage: () => pageQState,
  useCreateSpace: () => ({ mutate: vi.fn(), isPending: false }),
  useMyCapabilities: () => noopQuery({ canCreateSpaces: who.canCreate }),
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
vi.mock("./SpaceSwitcher", () => ({
  // Renders the `pending` prop Sidebar actually passes, so this also checks the wiring.
  SpaceSwitcher: (props: { pending?: boolean }) =>
    createElement("div", { "data-testid": "space-switcher", "data-pending": String(!!props.pending) }),
}));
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

describe("Sidebar's render contract while current is pending", () => {
  it("renders the loading skeleton, not the empty state, while usePage is in flight", () => {
    pageQState = { status: "pending", data: undefined, isPending: true };
    const { container } = renderSidebar();
    expect(container.querySelector('[data-testid="sidebar-skeleton"]'), "the tree skeleton must render while pending").not.toBeNull();
    expect(container.textContent, 'must never read "No pages yet" while the space is still unknown').not.toContain("sidebar.noPages");
  });

  it("passes pending=true to SpaceSwitcher while current is pending", () => {
    pageQState = { status: "pending", data: undefined, isPending: true };
    const { container } = renderSidebar();
    expect(container.querySelector('[data-testid="space-switcher"]')?.getAttribute("data-pending")).toBe("true");
  });

  it("does not render the space-settings button or Home row while pending", () => {
    pageQState = { status: "pending", data: undefined, isPending: true };
    const { container } = renderSidebar();
    expect(container.querySelector('[data-testid="sidebar-home"]'), "the Home row has no space to point at yet").toBeNull();
    expect(container.querySelector('[data-testid="space-settings-open"]'), "space-settings has no space to point at yet").toBeNull();
  });

  it("never builds an '[object Object]' URL from a pending `current`", () => {
    pageQState = { status: "pending", data: undefined, isPending: true };
    const { container } = renderSidebar();
    expect(container.innerHTML).not.toContain("[object Object]");
  });

  it("once resolved, the Home row navigates to the page's own space", () => {

    pageQState = { status: "success", data: { spaceId: "space-page" }, isPending: false };
    const { container } = renderSidebar();
    const home = container.querySelector('[data-testid="sidebar-home"]');
    expect(home, "the Home row must render once current resolves to a real space").not.toBeNull();
    act(() => { home!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(navigateMock, "must navigate to the page's own space").toHaveBeenCalledWith("/spaces/space-page");
    expect(container.querySelector('[data-testid="space-switcher"]')?.getAttribute("data-pending"), "pending must be false once current has resolved").toBe("false");
    expect(navigateMock, "must never fall back to spaces[0]'s id").not.toHaveBeenCalledWith("/spaces/space-zero");
  });
});

describe("a sidebar with no spaces", () => {
  it.each([[true, "sidebar.noSpaces"], [false, "home.emptyTitle"]] as const)("points at the create button only for those who have it (%s)", (canCreate, key) => {
    who.canCreate = canCreate;
    who.spaces = [];
    pageQState = { status: "success", data: undefined, isPending: false };
    const { container } = renderSidebar();
    expect(container.textContent).toContain(key);
    if (!canCreate) expect(container.textContent).not.toContain("sidebar.noSpaces");
  });
});
