// @vitest-environment happy-dom
//
// An address under settings that names no tab (/admin/xyz) rendered a blank page. Every area now goes to
// its first reachable tab.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ status: "member", token: "tok", logout: () => {} }) }));
vi.mock("../app/AppShell", () => ({ AppShell: (p: { children?: unknown }) => p.children }));
vi.mock("./SettingsShell", async (original) => ({
  ...(await original<object>()),
  SettingsShell: (p: { children?: unknown }) => p.children,
}));
vi.mock("../data/queries", async (original) => ({
  ...(await original<object>()),
  useAdminSurfaces: () => ({ data: ["members"], isLoading: false, isError: false }),
  useBranding: () => ({ data: undefined, isError: false }),
  useResolvedSpaceState: () => ({ data: { id: "s1", name: "S", capability: "view", canModerate: true }, isError: false }),
  useResolvedSpace: () => ({ id: "s1", name: "S", capability: "view", canModerate: true }),
}));
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ setActiveSpaceId: () => {} }) }));
vi.mock("./MembersPage", () => ({ MembersPage: () => "members tab" }));
vi.mock("./SpaceModerationTab", () => ({ SpaceModerationTab: () => "moderation tab" }));

const { AdminRoot } = await import("./AdminPage");
const { SpaceSettingsRoot } = await import("./SpaceSettingsPage");

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

function visit(area: string, Area: () => unknown, address: string): string {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const At = () => createElement("output", null, useLocation().pathname);
  act(() => {
    root = createRoot(host);
    root.render(
      createElement(MemoryRouter, { initialEntries: [address] },
        createElement(Routes, null, createElement(Route, { path: area, element: createElement(Area as () => null) })),
        createElement(At)),
    );
  });
  return host.textContent ?? "";
}

describe("a settings address that names no tab", () => {
  for (const address of ["/admin/xyz", "/admin/members/nope"]) {
    it(`${address} shows the first workspace tab`, () => {
      expect(visit("/admin/*", AdminRoot, address)).toBe("members tab/admin/members");
    });
  }

  it("shows the first tab this person can open in space settings", () => {
    expect(visit("/spaces/:spaceId/settings/*", SpaceSettingsRoot, "/spaces/s1/settings/nope"))
      .toBe("moderation tab/spaces/s1/settings/moderation");
  });
});
