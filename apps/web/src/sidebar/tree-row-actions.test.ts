// @vitest-environment happy-dom
//
// Tree row actions through the real PageTree: the "+" button adds a child page, the row menu is
// grouped and offers "Copy link" (permanent delete only in direct_only spaces), and the read-only
// public tree gets neither.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

const roots: Root[] = [];
afterEach(async () => {
  // unmount rather than clearing innerHTML, so React removes its portal nodes (open menus included).
  await act(async () => { for (const r of roots.splice(0)) r.unmount(); });
  document.body.innerHTML = "";
});

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { PageTree } = await import("./PageTree");
type Props = Parameters<typeof PageTree>[0];

const node = (pageId: string) => ({
  id: `page:${pageId}`, name: pageId, pageId, spaceId: "s1",
  published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0,
});

async function render(p: Partial<Props>): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(createElement(PageTree, { nodes: [node("p1"), node("p2")], selectedId: null, onOpen: () => {}, ...p }));
  });
  return container;
}

function row(container: HTMLElement, name: string): HTMLElement {
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="tree-page"]'));
  const found = rows.find((r) => r.querySelector('[data-testid="tree-page-name"]')?.textContent === name);
  if (!found) throw new Error(`row ${name} not rendered`);
  return found;
}

function realClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}

async function openMenu(container: HTMLElement, name: string): Promise<HTMLElement> {
  await act(async () => { realClick(row(container, name).querySelector('[data-testid="page-actions"]')!); });
  const menu = document.querySelector<HTMLElement>('[data-testid="page-menu"]');
  if (!menu) throw new Error("row menu did not open");
  return menu;
}

describe("offers the add-inside button on a tree row", () => {
  it("adds a child of this row and does not open the row", async () => {
    const onRowAction = vi.fn();
    const onOpen = vi.fn();
    const container = await render({ canEdit: true, onRowAction, onOpen });
    const add = row(container, "p2").querySelector<HTMLButtonElement>('[data-testid="tree-add-child"]');
    expect(add, "an editable row has no add-inside button").not.toBeNull();
    await act(async () => { add!.click(); });
    expect(onRowAction).toHaveBeenCalledWith("subpage", expect.objectContaining({ pageId: "p2" }));
    expect(onOpen, "the + click fell through to opening the row").not.toHaveBeenCalled();
  });

  it("is a labelled, tabbable button inside the reveal span that opens on focus-within", async () => {
    const container = await render({ canEdit: true, onRowAction: () => {} });
    const add = row(container, "p1").querySelector<HTMLButtonElement>('[data-testid="tree-add-child"]')!;
    expect(add.tagName).toBe("BUTTON");
    expect(add.getAttribute("aria-label")).toBe("sidebar.addChild");
    expect(add.tabIndex).toBe(0);
    expect(add.className).toContain("focus-visible:ring-2");
    const reveal = add.closest<HTMLElement>('[data-testid="tree-row-menu"]')!;
    expect(reveal.className).toContain("group-focus-within:grid-cols-[1fr]");
  });

  it("is absent for a view-only member and for the read-only public tree", async () => {
    const viewOnly = await render({ canEdit: false, onRowAction: () => {}, onTogglePin: () => {} });
    expect(viewOnly.querySelector('[data-testid="tree-add-child"]')).toBeNull();
    const publicTree = await render({});
    expect(publicTree.querySelector('[data-testid="tree-add-child"]')).toBeNull();
    expect(publicTree.querySelector('[data-testid="page-actions"]')).toBeNull();
  });
});

describe("offers the grouped menu on a tree row", () => {
  it("draws organise / share / edit / discard as four blocks with a separator between each", async () => {
    const container = await render({ canEdit: true, onRowAction: () => {}, onTogglePin: () => {} });
    const menu = await openMenu(container, "p1");
    const order = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"], [data-testid="page-menu-separator"]'))
      .map((el) => el.getAttribute("data-testid") ?? "?");
    expect(order).toEqual([
      "tree-pin-menu-item", "add-subpage",
      "page-menu-separator",
      "tree-copy-link", "tree-share",
      "page-menu-separator",
      "tree-rename", "tree-duplicate-page", "tree-move",
      "page-menu-separator",
      "tree-trash",
    ]);
  });

  it.each(["trash_only", "both"] as const)("a space with a trash offers Move to trash only (%s)", async (deleteMode) => {
    const container = await render({ canEdit: true, onRowAction: () => {}, deleteMode });
    const menu = await openMenu(container, "p1");
    expect(menu.querySelector('[data-testid="tree-trash"]')).not.toBeNull();
    expect(menu.querySelector('[data-testid="tree-delete-forever"]')).toBeNull();
    expect(menu.textContent).not.toContain("sidebar.deleteForever");
  });

  it("a space with no trash (direct_only) keeps the permanent delete as the row's discard entry", async () => {
    const onRowAction = vi.fn();
    const container = await render({ canEdit: true, onRowAction, deleteMode: "direct_only" });
    const menu = await openMenu(container, "p1");
    expect(menu.querySelector('[data-testid="tree-trash"]')).toBeNull();
    const forever = menu.querySelector('[data-testid="tree-delete-forever"]');
    expect(forever, "deletion is unreachable from the tree in a direct_only space").not.toBeNull();
    await act(async () => { realClick(forever!); });
    expect(onRowAction).toHaveBeenCalledWith("deleteForever", expect.objectContaining({ pageId: "p1" }));
  });

  it("Copy link works for the row, including for view-only members", async () => {

    const onRowAction = vi.fn();
    const container = await render({ canEdit: false, onRowAction, onTogglePin: () => {} });
    const menu = await openMenu(container, "p2");
    const order = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"], [data-testid="page-menu-separator"]'))
      .map((el) => el.getAttribute("data-testid"));
    expect(order).toEqual(["tree-pin-menu-item", "page-menu-separator", "tree-copy-link"]);
    await act(async () => { realClick(menu.querySelector('[data-testid="tree-copy-link"]')!); });
    expect(onRowAction).toHaveBeenCalledWith("copyLink", expect.objectContaining({ pageId: "p2" }));
  });

  it("a view-only member keeps the menu (for Copy link) on a row that is already pinned", async () => {
    const container = await render({
      nodes: [{ ...node("p1"), pinned: true }], canEdit: false, onRowAction: () => {}, onTogglePin: () => {},
    });
    const menu = await openMenu(container, "p1");
    expect(menu.querySelector('[data-testid="tree-copy-link"]')).not.toBeNull();
    expect(menu.querySelector('[data-testid="tree-pin-menu-item"]'), "a pinned row's menu offers pinning again").toBeNull();
  });
});
