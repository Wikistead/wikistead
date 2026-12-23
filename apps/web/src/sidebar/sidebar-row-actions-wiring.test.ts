// @vitest-environment happy-dom
//
// Sidebar's handling of tree row actions through the real PageTree: trash with undo, copy link,
// add inside, and the header's split new-page control. Rendering is covered in tree-row-actions.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

interface QueryLike<T> { status: "success"; data: T; isLoading: boolean; isError: boolean; isPending: boolean; refetch: () => void }
const noopQuery = <T,>(data: T): QueryLike<T> => ({ status: "success", data, isLoading: false, isError: false, isPending: false, refetch: vi.fn() });

type MutateOpts = { onSuccess?: (r?: unknown) => void; onError?: (e: unknown) => void };
const h = vi.hoisted(() => ({
  pages: [
    { id: "p1", spaceId: "space-page", parentId: null, title: "Source", position: 0 },
    { id: "p2", spaceId: "space-page", parentId: null, title: "Open", position: 1 },
  ],
  navigate: vi.fn(),
  deleteMutate: vi.fn(),
  restoreMutate: vi.fn(),
  createMutate: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  confirmOpen: vi.fn(),
  directDeleteMutate: vi.fn(),
  deleteMode: "trash_only" as "trash_only" | "direct_only",
  capability: "edit" as "edit" | "manage",
}));

vi.mock("./WorkspaceSwitcher", () => ({ WorkspaceSwitcher: () => null }));
vi.mock("react-router-dom", () => ({ useParams: () => ({ pageId: "p2" }), useNavigate: () => h.navigate }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok", canonicalOrigin: "https://acme.example" }) }));
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ activeSpaceId: null, setActiveSpaceId: vi.fn() }) }));
vi.mock("../data/queries", () => ({
  useSpacesPage: () => noopQuery({ spaces: [{ id: "space-page", name: "Space Page", capability: h.capability, deleteMode: h.deleteMode }], hasMore: false }),
  useResolvedSpaces: () => noopQuery({}),
  usePins: () => noopQuery([]),
  usePage: () => ({ status: "success", data: { spaceId: "space-page" }, isPending: false }),
  useCreateSpace: () => ({ mutate: vi.fn(), isPending: false }),
  useMyCapabilities: () => noopQuery({ canCreateSpaces: true }),
  useRenameSpace: () => ({ mutate: vi.fn() }),
  useCreatePage: () => ({ mutate: h.createMutate, isPending: false }),
  useRenamePage: () => ({ mutate: vi.fn() }),
  useDeletePage: () => ({ mutate: h.deleteMutate }),
  useRestorePage: () => ({ mutate: h.restoreMutate }),
  useDirectDeletePage: () => ({ mutate: h.directDeleteMutate }),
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
      byParent: new Map([[null, { pages: h.pages }]]),
      placeholdersError: null,
      expand: vi.fn(), collapse: vi.fn(), loadMore: vi.fn(), loadMorePlaceholders: vi.fn(),
    }),
    buildLazyNodes: () => h.pages.map((p) => ({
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
// The switcher stub reports which space actions Sidebar hands it, and exposes them as buttons.
vi.mock("./SpaceSwitcher", () => ({
  SpaceSwitcher: (p: { onExportSpace?: () => void; onOpenSettings?: () => void }) => createElement("div", {
    "data-testid": "space-switcher",
    "data-export": String(!!p.onExportSpace),
    "data-settings": String(!!p.onOpenSettings),
  }, p.onOpenSettings && createElement("button", { "data-testid": "stub-open-settings", onClick: p.onOpenSettings })),
}));
vi.mock("./SidebarFooter", () => ({
  SidebarFooter: (p: { spaceId: string; showTrash: boolean; trashTabHref: string | null }) => createElement("div", {
    "data-testid": "footer-stub", "data-space": p.spaceId, "data-trash": String(p.showTrash), "data-trash-tab": p.trashTabHref ?? "",
  }),
}));
vi.mock("./TemplatePickerDialog", () => ({
  TemplatePickerDialog: (p: { open: boolean }) => createElement("div", { "data-testid": "template-picker-stub", "data-open": String(p.open) }),
}));
// An open confirm dialog is recorded, and its confirm is exposed as a button.
vi.mock("../ui/dialogs", () => ({
  RenameDialog: () => null,
  ConfirmDialog: (p: { open: boolean; typedConfirmText?: string; onConfirm: () => void }) => {
    if (!p.open) return null;
    h.confirmOpen(p.typedConfirmText);
    return createElement("button", { "data-testid": "confirm-stub", onClick: p.onConfirm });
  },
}));
vi.mock("../app/DeleteBacklinkWarning", () => ({ DeleteBacklinkWarning: () => null }));
vi.mock("./MovePageDialog", () => ({
  MovePageDialog: (p: { source: { pageId: string; spaceId: string; title: string; parentId: string | null } | null; acrossSpaces?: boolean; knownPages?: unknown[] }) =>
    createElement("div", {
      "data-testid": "move-stub",
      "data-source": p.source ? JSON.stringify(p.source) : "",
      "data-across": String(!!p.acrossSpaces),
      "data-known": String(p.knownPages?.length ?? 0),
    }),
}));
vi.mock("../ui/ShareDialog", () => ({ ShareDialog: () => null }));
vi.mock("../data/exportApi", () => ({ downloadSpaceExport: vi.fn() }));
vi.mock("../ui/toast", () => ({ notify: { success: h.notifySuccess, error: h.notifyError } }));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));
vi.mock("../settings/space-tabs", () => ({
  landingSpaceTab: (s?: { capability?: string }) => (s?.capability === "manage" ? "general" : null),
  reachableSpaceTabs: (s?: { capability?: string }) => (s?.capability === "manage" ? ["general", "trash"] : []),
}));

const { Sidebar } = await import("./Sidebar");

const roots: Root[] = [];
beforeEach(() => {
  // every mutation succeeds at once
  h.deleteMutate.mockImplementation((_a: unknown, o?: MutateOpts) => o?.onSuccess?.());
  h.restoreMutate.mockImplementation((_a: unknown, o?: MutateOpts) => o?.onSuccess?.({ reparented: false }));
});
afterEach(async () => {
  await act(async () => { for (const r of roots.splice(0)) r.unmount(); });
  h.capability = "edit";
  h.deleteMode = "trash_only";
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function renderSidebar(): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => { root.render(createElement(Sidebar)); });
  return container;
}

function realClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}

async function pickFromRowMenu(container: HTMLElement, rowName: string, itemTestId: string): Promise<void> {
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="tree-page"]'));
  const row = rows.find((r) => r.querySelector('[data-testid="tree-page-name"]')?.textContent === rowName);
  if (!row) throw new Error(`row ${rowName} not rendered`);
  await act(async () => { realClick(row.querySelector('[data-testid="page-actions"]')!); });
  const item = document.querySelector(`[data-testid="${itemTestId}"]`);
  if (!item) throw new Error(`${itemTestId} not in the row menu`);
  await act(async () => { realClick(item); });
}

type Toast = { duration?: number; action?: { label: string; onClick: () => void } };
const lastToast = (): [string, Toast | undefined] => h.notifySuccess.mock.calls.at(-1) as [string, Toast | undefined];

describe("moves a page to trash from the tree", () => {
  it("trashes at once (no confirm) and offers an Undo that restores the page", async () => {
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Source", "tree-trash");
    expect(h.confirmOpen, "a confirm dialog opened before trashing").not.toHaveBeenCalled();
    expect(h.deleteMutate).toHaveBeenCalledWith({ pageId: "p1", spaceId: "space-page" }, expect.anything());
    const [title, opts] = lastToast();
    expect(title).toBe("toast.pageTrashed");
    expect(opts?.action?.label).toBe("sidebar.undo");
    expect(opts?.duration ?? 0, "an undo toast needs time to be pressed").toBeGreaterThanOrEqual(6000);
    expect(h.restoreMutate).not.toHaveBeenCalled();
    act(() => { opts!.action!.onClick(); });
    expect(h.restoreMutate).toHaveBeenCalledWith({ pageId: "p1", spaceId: "space-page" }, expect.anything());
    expect(h.navigate, "trashing a page that is not open must not navigate").not.toHaveBeenCalled();
  });

  it("trashing the open page navigates away, and Undo brings the user back", async () => {
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Open", "tree-trash");
    expect(h.navigate).toHaveBeenCalledWith("/", { replace: true });
    act(() => { lastToast()[1]!.action!.onClick(); });
    expect(h.navigate).toHaveBeenLastCalledWith("/p/p2");
  });

  it("a failed undo says so instead of staying silent", async () => {
    h.restoreMutate.mockImplementation((_a: unknown, o?: MutateOpts) => o?.onError?.(new Error("403")));
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Source", "tree-trash");
    act(() => { lastToast()[1]!.action!.onClick(); });
    expect(h.notifyError).toHaveBeenCalledWith("sidebar.undoFailed");
  });

  it("a failed trash shows the failure and offers no undo", async () => {
    h.deleteMutate.mockImplementation((_a: unknown, o?: MutateOpts) => o?.onError?.(new Error("500")));
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Source", "tree-trash");
    expect(h.notifyError).toHaveBeenCalledWith("errors.generic"); // the mapper's generic sentence
    expect(h.notifySuccess).not.toHaveBeenCalled();
  });
});

describe("copies the link and adds inside from the tree", () => {
  it("copies the page (member) URL on the canonical origin", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Source", "tree-copy-link");
    expect(writeText).toHaveBeenCalledWith("https://acme.example/p/p1");
    await act(async () => {});
    expect(h.notifySuccess, "the toast says only members can open it").toHaveBeenCalledWith("toast.memberLinkCopied");
  });

  it("the row + creates a page whose parent is that row", async () => {
    const container = await renderSidebar();
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="tree-page"]'));
    const add = rows[0]!.querySelector<HTMLButtonElement>('[data-testid="tree-add-child"]')!;
    await act(async () => { add.click(); });
    expect(h.createMutate).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space-page", parentId: "p1" }), expect.anything());
  });
});

describe("offers the split new-page control", () => {
  it("creates a blank root page from the main half and opens templates from the chevron", async () => {
    const container = await renderSidebar();
    const split = container.querySelector('[data-testid="new-page-split"]');
    expect(split, "an editor sees no split new-page control").not.toBeNull();
    expect(container.querySelector('[data-testid="template-picker-stub"]')?.getAttribute("data-open")).toBe("false");
    await act(async () => { split!.querySelector<HTMLButtonElement>('[data-testid="new-page-from-template"]')!.click(); });
    expect(container.querySelector('[data-testid="template-picker-stub"]')?.getAttribute("data-open")).toBe("true");
    expect(h.createMutate, "the chevron created a page instead of opening the picker").not.toHaveBeenCalled();
    await act(async () => { split!.querySelector<HTMLButtonElement>('[data-testid="new-page"]')!.click(); });
    expect(h.createMutate).toHaveBeenCalledWith(expect.objectContaining({ spaceId: "space-page", parentId: null }), expect.anything());
  });
});

describe("hands the space switcher its props", () => {
  it("an editor (no settings to reach) keeps export in the switcher and gets no settings entry", async () => {
    const container = await renderSidebar();
    const sw = container.querySelector('[data-testid="space-switcher"]')!;
    expect(sw.getAttribute("data-export"), "the Open-formats exit vanished for a non-manager").toBe("true");
    expect(sw.getAttribute("data-settings")).toBe("false");
  });

  it("a manager gets the settings entry for the resolved tab, and no export", async () => {
    h.capability = "manage";
    const container = await renderSidebar();
    const sw = container.querySelector('[data-testid="space-switcher"]')!;
    expect(sw.getAttribute("data-export"), "export is in space settings for a manager").toBe("false");
    expect(sw.getAttribute("data-settings")).toBe("true");
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="stub-open-settings"]')!.click(); });
    expect(h.navigate).toHaveBeenCalledWith("/spaces/space-page/settings/general");
  });
});

describe("renders the footer", () => {
  it("an editor gets the footer with Trash but no trash-tab link", async () => {
    const container = await renderSidebar();
    const f = container.querySelector('[data-testid="footer-stub"]')!;
    expect(f, "the footer is missing").not.toBeNull();
    expect(f.getAttribute("data-space")).toBe("space-page");
    expect(f.getAttribute("data-trash")).toBe("true");
    expect(f.getAttribute("data-trash-tab")).toBe("");
  });

  it("a manager's Trash links to the space's trash tab", async () => {
    h.capability = "manage";
    const container = await renderSidebar();
    expect(container.querySelector('[data-testid="footer-stub"]')!.getAttribute("data-trash-tab")).toBe("/spaces/space-page/settings/trash");
  });
});

describe("offers permanent delete in a space with no trash", () => {
  it("asks for the typed confirm, and deletes only once it is confirmed", async () => {
    h.deleteMode = "direct_only";
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Source", "tree-delete-forever");
    expect(h.confirmOpen, "the permanent delete skipped its typed confirm").toHaveBeenCalledWith("Source");
    expect(h.directDeleteMutate).not.toHaveBeenCalled();
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-testid="confirm-stub"]')!.click(); });
    expect(h.directDeleteMutate).toHaveBeenCalledWith({ pageId: "p1", spaceId: "space-page" }, expect.anything());
    expect(h.deleteMutate, "a no-trash space moved the page to a trash").not.toHaveBeenCalled();
  });
});

describe("opens Move to... from the tree", () => {
  it("opens the move dialog for that row, same-space only for an editor", async () => {

    const container = await renderSidebar();
    expect(container.querySelector('[data-testid="move-stub"]')!.getAttribute("data-source")).toBe("");
    await pickFromRowMenu(container, "Source", "tree-move");
    const stub = container.querySelector('[data-testid="move-stub"]')!;
    expect(JSON.parse(stub.getAttribute("data-source")!)).toEqual({ pageId: "p1", spaceId: "space-page", title: "Source", parentId: null });
    expect(stub.getAttribute("data-known")).toBe("2");
    expect(stub.getAttribute("data-across"), "an editor was offered a cross-space move (needs manage)").toBe("false");
  });

  it("a space manager is offered other spaces", async () => {
    h.capability = "manage";
    const container = await renderSidebar();
    await pickFromRowMenu(container, "Source", "tree-move");
    expect(container.querySelector('[data-testid="move-stub"]')!.getAttribute("data-across")).toBe("true");
  });
});
