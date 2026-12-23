// @vitest-environment happy-dom
//
// The rail's fixed footer (Recent changes / Templates / Trash) and the Trash popover, rendered for real
// (react-router's MemoryRouter, Radix's popover) over mocked trash queries.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

type Trash = { data?: { id: string; title: string; deletedAt: string; deletedBy: null; descendants: number }[]; isLoading: boolean; isError: boolean; refetch: () => void };
const h = vi.hoisted(() => ({
  trashCalls: [] as [string, boolean | undefined][],
  trash: { data: [], isLoading: false, isError: false, refetch: () => {} } as Trash,
  restoreMutate: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: { name?: string }) => (o?.name ? `${k}:${o.name}` : k), i18n: { language: "en" } }),
}));
vi.mock("../data/queries", () => ({
  useSpaceTrash: (spaceId: string, enabled?: boolean) => { h.trashCalls.push([spaceId, enabled]); return h.trash; },
  useRestorePage: () => ({ mutate: h.restoreMutate, isPending: false, variables: undefined }),
}));
vi.mock("../ui/toast", () => ({ notify: { info: h.info, error: h.error, success: vi.fn() } }));

const { SidebarFooter } = await import("./SidebarFooter");
const { TRASH_POPOVER_LIMIT } = await import("./TrashPopover");

const entry = (i: number) => ({ id: `t${i}`, title: `Trashed ${i}`, deletedAt: new Date(Date.now() - i * 60_000).toISOString(), deletedBy: null, descendants: 0 });

let root: Root | undefined;
beforeEach(() => {
  h.trashCalls = [];
  h.trash = { data: [], isLoading: false, isError: false, refetch: vi.fn() };
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function render(p: { showTrash?: boolean; trashTabHref?: string | null } = {}): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: ["/p/x"] },
      createElement(SidebarFooter, { spaceId: "s1", showTrash: p.showTrash ?? true, trashTabHref: p.trashTabHref ?? null })));
  });
  return host;
}

function realClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}

async function openTrash(host: HTMLElement): Promise<HTMLElement> {
  await act(async () => { realClick(host.querySelector('[data-testid="sidebar-footer-trash"]')!); });
  const pop = document.querySelector<HTMLElement>('[data-testid="trash-popover"]');
  if (!pop) throw new Error("the trash popover did not open");
  return pop;
}

describe("sidebar footer", () => {
  it("links Recent changes and Templates to their screens, then Trash, in that order", async () => {
    const host = await render();
    const footer = host.querySelector('[data-testid="sidebar-footer"]')!;
    expect(footer.tagName).toBe("NAV");
    const items = Array.from(footer.children).map((c) => c.getAttribute("data-testid"));
    expect(items).toEqual(["sidebar-footer-changes", "sidebar-footer-templates", "sidebar-footer-trash"]);
    expect(host.querySelector('[data-testid="sidebar-footer-changes"]')!.getAttribute("href")).toBe("/changes");
    expect(host.querySelector('[data-testid="sidebar-footer-templates"]')!.getAttribute("href")).toBe("/templates");
    expect(host.querySelector('[data-testid="sidebar-footer-changes"]')!.textContent).toContain("sidebar.footerChanges");
  });

  it("is pinned to the bottom of the rail (mt-auto) and rows are 28px", async () => {
    const host = await render();
    expect(host.querySelector('[data-testid="sidebar-footer"]')!.className).toContain("mt-auto");
    for (const id of ["sidebar-footer-changes", "sidebar-footer-templates", "sidebar-footer-trash"]) {
      expect(host.querySelector(`[data-testid="${id}"]`)!.className).toContain("h-7");
    }
  });

  it("no Trash for a member who cannot trash pages", async () => {
    const host = await render({ showTrash: false });
    expect(host.querySelector('[data-testid="sidebar-footer-trash"]')).toBeNull();
  });
});

describe("trash popover", () => {
  it("does not fetch the trash until it is opened", async () => {
    const host = await render();
    expect(h.trashCalls.every(([, enabled]) => enabled === false), "the trash was fetched with the popover closed").toBe(true);
    await openTrash(host);
    expect(h.trashCalls.at(-1)).toEqual(["s1", true]);
  });

  it(`lists at most ${TRASH_POPOVER_LIMIT} recent entries in server order and restores one`, async () => {
    h.trash = { data: Array.from({ length: 8 }, (_, i) => entry(i)), isLoading: false, isError: false, refetch: vi.fn() };
    const host = await render();
    const pop = await openTrash(host);
    const rows = Array.from(pop.querySelectorAll('[data-testid="trash-popover-row"]'));
    expect(rows.length).toBe(TRASH_POPOVER_LIMIT);
    expect(rows[0]!.textContent).toContain("Trashed 0");
    const restore = rows[1]!.querySelector<HTMLButtonElement>('[data-testid="trash-popover-restore"]')!;
    expect(restore.getAttribute("aria-label")).toBe("sidebar.trashRestoreNamed:Trashed 1");
    await act(async () => { restore.click(); });
    expect(h.restoreMutate).toHaveBeenCalledWith({ pageId: "t1", spaceId: "s1" }, expect.anything());
  });

  it("toasts only when a restore lands at the root", async () => {
    h.trash = { data: [entry(0)], isLoading: false, isError: false, refetch: vi.fn() };
    h.restoreMutate.mockImplementationOnce((_a: unknown, o: { onSuccess: (r: { reparented: boolean }) => void }) => o.onSuccess({ reparented: false }));
    h.restoreMutate.mockImplementationOnce((_a: unknown, o: { onSuccess: (r: { reparented: boolean }) => void }) => o.onSuccess({ reparented: true }));
    const host = await render();
    const pop = await openTrash(host);
    const btn = pop.querySelector<HTMLButtonElement>('[data-testid="trash-popover-restore"]')!;
    await act(async () => { btn.click(); });
    expect(h.info).not.toHaveBeenCalled();
    await act(async () => { btn.click(); });
    expect(h.info).toHaveBeenCalledWith("spaceTrash.restoredReparented");
  });

  it("says when the trash is empty and says when the read failed", async () => {
    const host = await render();
    let pop = await openTrash(host);
    expect(pop.querySelector('[data-testid="trash-popover-empty"]')).not.toBeNull();
    await act(async () => root!.unmount());
    document.body.innerHTML = "";

    h.trash = { data: undefined, isLoading: false, isError: true, refetch: vi.fn() };
    const host2 = await render();
    pop = await openTrash(host2);
    expect(pop.querySelector('[data-testid="trash-popover-failed"]')).not.toBeNull();
    expect(pop.querySelector('[data-testid="trash-popover-empty"]'), "a failed read rendered as an empty trash").toBeNull();
  });

  it("links to the trash tab only when the user can reach it", async () => {

    const host = await render({ trashTabHref: "/spaces/s1/settings/trash" });
    const pop = await openTrash(host);
    expect(pop.querySelector('[data-testid="trash-popover-open-tab"]')?.getAttribute("href")).toBe("/spaces/s1/settings/trash");
    await act(async () => root!.unmount());
    document.body.innerHTML = "";
    const host2 = await render({ trashTabHref: null });
    const pop2 = await openTrash(host2);
    expect(pop2.querySelector('[data-testid="trash-popover-open-tab"]')).toBeNull();
  });
});
