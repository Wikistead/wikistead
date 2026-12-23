// @vitest-environment happy-dom
//
// Tree rows, the Home entry and pinned rows share one 28px height. Renders the real PageTree and reads
// the row positions.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { PageTree, TREE_ROW_H } = await import("./PageTree");

const node = (pageId: string) => ({
  id: `page:${pageId}`, name: pageId, pageId, spaceId: "s1",
  published: true, unpublished: false, private: false, taskDone: 0, taskTotal: 0,
});

describe("sidebar rows share one 28px height", () => {
  it("react-arborist lays tree rows out 28px apart", async () => {
    expect(TREE_ROW_H).toBe(28);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(PageTree, { nodes: [node("p1"), node("p2")], selectedId: null, onOpen: () => {} }));
    });
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(rows.length).toBe(2);
    expect(rows[0]!.style.height).toBe("28px");
    expect(rows[1]!.style.top).toBe("28px");
  });
});
