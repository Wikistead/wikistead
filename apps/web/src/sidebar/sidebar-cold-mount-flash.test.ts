// @vitest-environment happy-dom
//
// A cold mount into a space (no placeholder data, `isLoading` true) shows the skeleton, not
// "No pages yet". The space-switch case is in sidebar-stale-placeholder-paint.test.ts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

interface QueryLike<T> { status: "pending" | "success" | "error"; data: T | undefined; isLoading?: boolean; isError?: boolean; isPending?: boolean; refetch?: () => void; }

const noopQuery = <T,>(data: T): QueryLike<T> => ({ status: "success", data, isLoading: false, isError: false, isPending: false, refetch: vi.fn() });

let paintState: { isLoading: boolean; isPlaceholderData: boolean; isError: boolean };
let byParentState: Map<string | null, unknown>;

vi.mock("./WorkspaceSwitcher", () => ({ WorkspaceSwitcher: () => null }));
vi.mock("react-router-dom", () => ({
  useParams: () => ({ pageId: "p1" }),
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
// A resolved page, so `current` is a space immediately (the pending case is in
// sidebar-pending-render.test.ts).
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ activeSpaceId: null, setActiveSpaceId: vi.fn() }) }));
vi.mock("../data/queries", () => ({
  useSpacesPage: () => noopQuery({ spaces: [{ id: "space-zero", name: "Space Zero" }], hasMore: false }),
  useResolvedSpaces: () => noopQuery({}),
  usePins: () => noopQuery([]),
  usePage: () => noopQuery({ spaceId: "space-target" }),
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
    paint: { isLoading: paintState.isLoading, isPlaceholderData: paintState.isPlaceholderData, isError: paintState.isError, refetch: vi.fn() },
    byParent: byParentState,
    placeholdersError: null,
    expand: vi.fn(),
    collapse: vi.fn(),
    loadMore: vi.fn(),
    loadMorePlaceholders: vi.fn(),
  }),
  buildLazyNodes: () => [],
  afterIdForMove: () => null,
}));
vi.mock("./scroll-to-selection", () => ({ visibleBranchPages: (b: { pages?: unknown[] }) => b.pages ?? [] }));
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

describe("Sidebar on a cold mount into a space", () => {
  it("renders the skeleton, not the empty state, while loading with no rows", () => {
    paintState = { isLoading: true, isPlaceholderData: false, isError: false };
    byParentState = new Map(); // no data for this space yet: the first paint fetch
    const { container } = renderSidebar();
    expect(container.querySelector('[data-testid="sidebar-skeleton"]'), "must show the skeleton on a cold first-load, not fall through to the empty state before the query settles").not.toBeNull();
    expect(container.textContent, 'must never read "No pages yet" while the paint query has not yet returned any answer for this space').not.toContain("sidebar.noPages");
  });

  it("renders the empty state once the query settles with no rows", () => {
    // A confirmed-empty space still reaches "No pages yet".
    paintState = { isLoading: false, isPlaceholderData: false, isError: false };
    byParentState = new Map();
    const { container } = renderSidebar();
    expect(container.textContent).toContain("sidebar.noPages");
    expect(container.querySelector('[data-testid="sidebar-skeleton"]')).toBeNull();
  });

  it("renders the tree when rows arrived while the paint is still loading", () => {

    // Branch queries are independent of the paint, so rows that already arrived are shown.
    paintState = { isLoading: true, isPlaceholderData: false, isError: false };
    byParentState = new Map([[null, { id: null, pages: [{ id: "pg1", title: "Real page", hasChildren: false, position: 0 }], hasMore: false }]]);
    const { container } = renderSidebar();
    expect(container.querySelector('[data-testid="page-tree"]'), "already-loaded rows must render even while paint is still in its first fetch").not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-skeleton"]')).toBeNull();
  });
});
