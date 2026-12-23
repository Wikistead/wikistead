// @vitest-environment happy-dom
//
// Duplicating from the row menu shows a spinner on the source row via PageTree's `duplicatePending`
// context, without remounting rows (which would detach an open row menu). Renders the real PageTree.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { PageTree } = await import("./PageTree");
type Props = Parameters<typeof PageTree>[0];

const node = (pageId: string) => ({
  id: `page:${pageId}`,
  name: pageId,
  pageId,
  spaceId: "s1",
  published: true,
  unpublished: false,
  private: false,
  taskDone: 0,
  taskTotal: 0,
});
const nodes = [node("p1"), node("p2")];
const stableOpen = () => {};

function props(over: Partial<Props> = {}): Props {
  return { nodes, selectedId: null, onOpen: stableOpen, canEdit: true, onRowAction: () => {}, ...over };
}

async function render(p: Props): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(PageTree, p)); });
  return { container, root };
}

function row(container: HTMLElement, name: string): HTMLElement {
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-testid="tree-page"]'));
  const found = rows.find((r) => r.querySelector('[data-testid="tree-page-name"]')?.textContent === name);
  if (!found) throw new Error(`row ${name} not rendered (rows: ${rows.length})`);
  return found;
}

describe("the tree row shows duplicate progress without remounting", () => {
  it("draws the duplicate spinner on no row when idle", async () => {
    const { container } = await render(props());
    expect(container.querySelectorAll('[data-testid="tree-page"]').length).toBe(2);
    expect(container.querySelector('[data-testid="tree-duplicate-pending"]')).toBeNull();
  });

  it("shows the spinner on p1's row only and keeps both row elements", async () => {
    const { container, root } = await render(props());
    const p1Before = row(container, "p1");
    const p2Before = row(container, "p2");

    await act(async () => {
      root.render(createElement(PageTree, props({ duplicatePending: { busy: true, sourcePageId: "p1" } })));
    });
    const p1 = row(container, "p1");
    expect(p1.querySelector('[data-testid="tree-duplicate-pending"]'), "no progress on the row being duplicated").not.toBeNull();
    expect(p1.querySelector('[data-testid="tree-duplicate-pending"]')?.getAttribute("role")).toBe("status");
    expect(row(container, "p2").querySelector('[data-testid="tree-duplicate-pending"]')).toBeNull();
    // Same DOM element means the row was not remounted.
    expect(p1, "the pending flip remounted the row (NodeRow identity changed)").toBe(p1Before);
    expect(row(container, "p2")).toBe(p2Before);

    await act(async () => {
      root.render(createElement(PageTree, props({ duplicatePending: { busy: false, sourcePageId: null } })));
    });
    expect(container.querySelector('[data-testid="tree-duplicate-pending"]'), "the spinner outlived the mutation").toBeNull();
    expect(row(container, "p1")).toBe(p1Before);
  });

  it("a re-render with a fresh inline onOpen does not remount the rows", async () => {
    // Sidebar passes `onOpen` inline and re-renders when a create starts.
    const { container, root } = await render(props({ onOpen: () => {} }));
    const p1Before = row(container, "p1");
    await act(async () => {
      root.render(createElement(PageTree, props({ onOpen: () => {}, duplicatePending: { busy: true, sourcePageId: "p1" } })));
    });
    expect(row(container, "p1"), "a fresh onOpen identity remounted the row").toBe(p1Before);
  });

  it("disables the duplicate entry while any create is in flight", async () => {

    const onRowAction = vi.fn();
    const { container } = await render(props({ onRowAction, duplicatePending: { busy: true, sourcePageId: null } }));
    const trigger = row(container, "p2").querySelector('[data-testid="page-actions"]')!;
    await act(async () => { dispatchRealClick(trigger); });
    const item = document.querySelector<HTMLElement>('[data-testid="tree-duplicate-page"]');
    expect(item, "the row menu did not open").not.toBeNull();
    expect(item!.hasAttribute("data-disabled"), "the duplicate entry stays live while a create is in flight").toBe(true);
    await act(async () => { dispatchRealClick(item!); });
    expect(onRowAction).not.toHaveBeenCalledWith("duplicate", expect.anything());
  });
});

function dispatchRealClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}
