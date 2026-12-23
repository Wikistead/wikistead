// @vitest-environment happy-dom
// The ladder's extras: the audience count beside "everyone in the workspace", and one line that
// names the widest rung. Real render, hooks mocked at the `../data/queries` boundary.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}${JSON.stringify(o)}` : k), i18n: { language: "en" } }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../data/problem-message", () => ({ notifyProblem: vi.fn() }));
vi.mock("../ui/RoleTip", () => ({ RoleCaps: () => null }));

let access: { data?: { level: "view" | null; personal: boolean; memberCount?: number }; isError?: boolean } = {};
let pub: { data?: boolean } = {};
let links: { data?: unknown[] } = {};
vi.mock("../data/queries", () => ({
  useSpaceWorkspaceAccess: () => ({ refetch: () => {}, isError: false, ...access }),
  useSetSpaceWorkspaceAccess: () => ({ isPending: false, mutate: () => {} }),
  useSpacePublic: () => pub,
  useShareLinks: () => links,
}));

const { SpaceAccessLadder, SpaceWidestRung, widestRung } = await import("./SpaceAccessLadder");

let host: HTMLDivElement;
let root: Root;
const render = (c: ReturnType<typeof createElement>) => act(() => { root = createRoot(host); root.render(c); });
beforeEach(() => { access = {}; pub = {}; links = {}; host = document.createElement("div"); document.body.appendChild(host); });
afterEach(() => { act(() => root?.unmount()); host.remove(); });

describe("widest rung", () => {
  it("is the widest of web, link, workspace, invited", () => {
    expect(widestRung({ isPublic: true, linkCount: 2, workspaceLevel: "view" })).toBe("web");
    expect(widestRung({ isPublic: false, linkCount: 1, workspaceLevel: "view" })).toBe("link");
    expect(widestRung({ isPublic: false, linkCount: 0, workspaceLevel: "view" })).toBe("workspace");
    expect(widestRung({ isPublic: false, linkCount: 0, workspaceLevel: null })).toBe("invited");
  });

  it("says nothing until every read has answered, then names the rung", () => {
    access = { data: { level: null, personal: false } }; pub = { data: undefined }; links = { data: [] };
    render(createElement(SpaceWidestRung, { spaceId: "s1" }));
    expect(host.querySelector('[data-testid="space-widest-rung"]'), "an unanswered Web read must not read as 'invited only'").toBeNull();
    act(() => root.unmount());
    pub = { data: true };
    render(createElement(SpaceWidestRung, { spaceId: "s1" }));
    const line = host.querySelector('[data-testid="space-widest-rung"]');
    expect(line?.getAttribute("data-rung")).toBe("web");
    expect(line?.textContent).toContain("shareAccess.accessWeb");
  });
});

describe("the link rung counts only links that still open the space", () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const lineFor = (ls: { expiresAt: string | null }[]) => {
    access = { data: { level: "view", personal: false } }; pub = { data: false }; links = { data: ls };
    render(createElement(SpaceWidestRung, { spaceId: "s1" }));
    const rung = host.querySelector('[data-testid="space-widest-rung"]')?.getAttribute("data-rung");
    act(() => root.unmount());
    return rung;
  };

  it("falls back to the next rung, never 'anyone with the link', when every link expired", () => {
    expect(lineFor([{ expiresAt: past }, { expiresAt: past }])).toBe("workspace");
  });

  it("one live link among expired ones, or a link with no expiry, still reads as the link rung", () => {
    expect(lineFor([{ expiresAt: past }, { expiresAt: future }])).toBe("link");
    expect(lineFor([{ expiresAt: past }, { expiresAt: null }])).toBe("link");
  });
});

describe("the audience beside the workspace rung", () => {
  it("shows the member count when the server sent one, and nothing when it did not", () => {
    access = { data: { level: null, personal: false, memberCount: 12 } };
    render(createElement(SpaceAccessLadder, { spaceId: "s1" }));
    expect(host.querySelector('[data-testid="space-access-workspace-count"]')?.textContent).toContain('"count":12');
    act(() => root.unmount());
    access = { data: { level: null, personal: false } };
    render(createElement(SpaceAccessLadder, { spaceId: "s1" }));
    expect(host.querySelector('[data-testid="space-access-workspace-count"]')).toBeNull();
  });
});
