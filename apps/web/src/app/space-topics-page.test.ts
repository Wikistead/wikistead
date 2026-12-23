// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

type Q = { isLoading: boolean; isError: boolean; data?: { topics: { name: string; terms: string[]; pages: { id: string; title: string }[] }[]; tooLarge: boolean }; refetch: () => void };
let query: Q;
const refetch = vi.fn();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o && "count" in o ? `${k}:${o.count}` : o && "name" in o ? `${k}:${o.name}` : k) }),
}));
vi.mock("../data/queries", () => ({
  useSpaceTopics: () => query,
  useResolvedSpace: () => ({ id: "S", name: "Garden" }),
}));
vi.mock("./MemberPageLayout", () => ({
  MemberPageLayout: ({ title, children, testId }: { title: ReactNode; children: ReactNode; testId: string }) =>
    createElement("div", { "data-testid": testId }, createElement("h1", null, title), children),
}));
vi.mock("../ui/Skeleton", () => ({ PanelRowsSkeleton: () => null, useDelayedFlag: () => false }));

const { SpaceTopicsRoute } = await import("./SpaceTopicsPage");

function render(): HTMLDivElement {
  const container = document.createElement("div");
  act(() => {
    createRoot(container).render(
      createElement(MemoryRouter, { initialEntries: ["/spaces/S/topics"] },
        createElement(Routes, null, createElement(Route, { path: "/spaces/:spaceId/topics", element: createElement(SpaceTopicsRoute) }))),
    );
  });
  return container;
}
const $ = (c: HTMLElement, id: string) => c.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  refetch.mockReset();
});

describe("the space Topics view", () => {
  it("renders each topic's name, page count and page links in server order", () => {
    query = { isLoading: false, isError: false, refetch, data: { tooLarge: false, topics: [
      { name: "irrigation · pump", terms: ["irrigation", "pump"], pages: [{ id: "p1", title: "Drip lines" }, { id: "p2", title: "River pump" }] },
      { name: "", terms: [], pages: [{ id: "p3", title: "" }] },
    ] } };
    const c = render();
    expect(c.querySelector("h1")!.textContent).toBe("topics.titleIn:Garden");
    const sections = Array.from(c.querySelectorAll('[data-testid="space-topic"]'));
    expect(sections).toHaveLength(2);
    expect(sections[0]!.querySelector("h2")!.textContent).toBe("irrigation · pumptopics.pageCount:2");
    expect(sections[1]!.querySelector("h2")!.textContent).toBe("topics.unnamedtopics.pageCount:1");
    const link = $(c, "space-topic-page-p2") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/p/p2");
    expect(link.textContent).toBe("River pump");
    expect($(c, "space-topic-page-p3")!.textContent).toBe("common.untitled");
    expect($(c, "space-topics-empty")).toBeNull();
  });

  it("offers a retry when the request fails", () => {
    query = { isLoading: false, isError: true, refetch, data: undefined };
    const c = render();
    expect($(c, "space-topics-failed")).not.toBeNull();
    expect($(c, "space-topics-empty")).toBeNull();
    expect($(c, "space-topics-list")).toBeNull();
  });

  it("explains when the space is too large to group", () => {
    query = { isLoading: false, isError: false, refetch, data: { topics: [], tooLarge: true } };
    const c = render();
    expect($(c, "space-topics-too-large")).not.toBeNull();
    expect($(c, "space-topics-empty")).toBeNull();
  });

  it("shows the empty state when there is nothing to group", () => {
    query = { isLoading: false, isError: false, refetch, data: { topics: [], tooLarge: false } };
    const c = render();
    expect($(c, "space-topics-empty")).not.toBeNull();
    expect($(c, "space-topics-list")).toBeNull();
  });
});
