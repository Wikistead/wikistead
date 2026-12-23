// @vitest-environment happy-dom
//
// Sidebar passes the shared createPage mutation's pending duplicate to the real PageTree, so the
// source row shows a spinner. PageTree's side is in tree-duplicate-pending.test.ts.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

interface QueryLike<T> { status: "success"; data: T; isLoading: boolean; isError: boolean; isPending: boolean; refetch: () => void }
const noopQuery = <T,>(data: T): QueryLike<T> => ({ status: "success", data, isLoading: false, isError: false, isPending: false, refetch: vi.fn() });

const { pages } = vi.hoisted(() => ({
  pages: [
    { id: "p1", spaceId: "space-page", parentId: null, title: "Source", position: 0 },
    { id: "p2", spaceId: "space-page", parentId: null, title: "Other", position: 1 },
  ],
}));

vi.mock("./WorkspaceSwitcher", () => ({ WorkspaceSwitcher: () => null }));
vi.mock("react-router-dom", () => ({
  useParams: () => ({ pageId: "p2" }),
  useNavigate: () => vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ activeSpaceId: null, setActiveSpaceId: vi.fn() }) }));
vi.mock("../data/queries", () => ({
  useSpacesPage: () => noopQuery({ spaces: [{ id: "space-page", name: "Space Page", capability: "edit" }], hasMore: false }),
  useResolvedSpaces: () => noopQuery({}),
  usePins: () => noopQuery([]),
  usePage: () => ({ status: "success", data: { spaceId: "space-page" }, isPending: false }),
  useCreateSpace: () => ({ mutate: vi.fn(), isPending: false }),
  useMyCapabilities: () => noopQuery({ canCreateSpaces: true }),
  useRenameSpace: () => ({ mutate: vi.fn() }),
  // A duplicate of p1 is in flight on the shared createPage mutation.
  useCreatePage: () => ({ mutate: vi.fn(), isPending: true, variables: { spaceId: "space-page", title: "Source (copy)", fromPageId: "p1" } }),
  useRenamePage: () => ({ mutate: vi.fn() }),
  useDeletePage: () => ({ mutate: vi.fn() }),
  useRestorePage: () => ({ mutate: vi.fn() }),
  useDirectDeletePage: () => ({ mutate: vi.fn() }),
  useMovePage: () => ({ mutate: vi.fn() }),
  useCreatePin: () => ({ mutate: vi.fn() }),
  useDeletePin: () => ({ mutate: vi.fn() }),
  useReorderPins: () => ({ mutate: vi.fn() }),
}));
vi.mock("./lazy-tree", async (orig) => {
  const real = await orig<typeof import("./lazy-tree")>();
  return {
    ...real,
    useLazyPageTree: () => ({
      paint: { isLoading: false, isError: false, isPlaceholderData: false, refetch: vi.fn() },
      byParent: new Map([[null, { pages }]]),
      placeholdersError: null,
      expand: vi.fn(),
      collapse: vi.fn(),
      loadMore: vi.fn(),
      loadMorePlaceholders: vi.fn(),
    }),
    buildLazyNodes: () => pages.map((p) => ({
      id: `page:${p.id}`, name: p.title, pageId: p.id, spaceId: p.spaceId,
      published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0,
    })),
    afterIdForMove: () => null,
  };
});
vi.mock("./scroll-to-selection", async (orig) => {
  const real = await orig<typeof import("./scroll-to-selection")>();
  return { ...real, visibleBranchPages: (b: { pages: unknown[] }) => b.pages };
});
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

describe("Sidebar wires createPage's pending duplicate into the tree", () => {
  it("shows the spinner only on p1's row while duplicating p1", async () => {

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(createElement(Sidebar)); });

    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="tree-page"]'));
    const byName = (n: string) => rows.find((r) => r.querySelector('[data-testid="tree-page-name"]')?.textContent === n);
    expect(rows.length, "the real PageTree did not render the two rows").toBe(2);
    expect(byName("Source")?.querySelector('[data-testid="tree-duplicate-pending"]'), "no spinner on the row being duplicated").not.toBeNull();
    expect(byName("Other")?.querySelector('[data-testid="tree-duplicate-pending"]')).toBeNull();
  });
});
