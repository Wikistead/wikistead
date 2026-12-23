// Admin web publishing and embeds tab: section order, public space and page lists, the master
// switch notice, and the staged embed allowlist.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

let surfaceOn: boolean | undefined;
let spaces: { data?: { spaces: { id: string; name: string }[]; truncated: boolean }; isLoading: boolean; isError: boolean };
let spacesRefetch: ReturnType<typeof vi.fn>;
let pages: { data?: { pages: { id: string; title: string; spaceId: string; spaceName: string }[]; truncated: boolean }; isLoading: boolean; isError: boolean };
let pagesRefetch: ReturnType<typeof vi.fn>;
let providers: string[];
let saveHosts: ReturnType<typeof vi.fn>;

vi.mock("../data/queries", () => ({
  usePublicSurface: () => ({ data: surfaceOn, isLoading: false, isError: false, refetch: vi.fn() }),
  useSetPublicSurface: () => ({ mutate: vi.fn(), isPending: false }),
  useAdminPublicSpaces: () => ({ ...spaces, refetch: (...a: unknown[]) => spacesRefetch(...a) }),
  useAdminPublicPages: () => ({ ...pages, refetch: (...a: unknown[]) => pagesRefetch(...a) }),
  usePublicCopySetting: () => ({ data: true, isLoading: false, isError: false, refetch: vi.fn() }),
  useSetPublicCopy: () => ({ mutate: vi.fn(), isPending: false }),
  useEmbedProviders: () => ({ data: { providers }, isLoading: false, isError: false, refetch: vi.fn() }),
  useUpdateEmbedProviders: () => ({ mutateAsync: (...a: unknown[]) => saveHosts(...a), isPending: false }),
}));

const { AdminPublicTab } = await import("./AdminPublicTab");

let host: HTMLDivElement;
let root: Root;
let path = "";

function Where() {
  path = useLocation().pathname;
  return null;
}

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(MemoryRouter, { initialEntries: ["/admin/public"] },
      createElement(Where),
      createElement(Routes, null,
        createElement(Route, { path: "/admin/public", element: createElement(AdminPublicTab) }),
        createElement(Route, { path: "*", element: null }),
      )));
  });
  return host;
}
const q = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const qa = (sel: string) => Array.from(host.querySelectorAll(sel)) as HTMLElement[];
const click = (el: HTMLElement) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
function type(el: HTMLInputElement, value: string) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  surfaceOn = true;
  spaces = { data: { spaces: [{ id: "s1", name: "Handbook" }, { id: "s2", name: "Changelog" }], truncated: false }, isLoading: false, isError: false };
  spacesRefetch = vi.fn();
  pages = { data: { pages: [{ id: "p1", title: "Release notes", spaceId: "s9", spaceName: "Team" }], truncated: false }, isLoading: false, isError: false };
  pagesRefetch = vi.fn();
  providers = ["youtube.com"];
  saveHosts = vi.fn(async (hosts: string[]) => ({ providers: hosts }));
  path = "";
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe("Web publishing & embeds", () => {
  it("shows all sections on one tab in order", () => {
    draw();
    const sections = qa("section").map((s) => s.getAttribute("data-testid"));
    expect(sections).toEqual(["admin-public-switch", "admin-public-copy", "admin-public-spaces", "admin-public-pages", "admin-embeds"]);
    expect(q('[data-testid="public-copy-toggle"]')).toBeTruthy();
    expect(q('[data-testid="public-surface-toggle"]')).toBeTruthy();
  });

  it("lists the public spaces and opens a space's own settings from its row", () => {
    draw();
    const rows = qa('[data-testid="admin-public-space-row"]');
    expect(rows.map((r) => r.textContent)).toEqual(["HandbookadminPublic.spacesOpen", "ChangelogadminPublic.spacesOpen"]);
    click(rows[1]!.querySelector('[data-testid="admin-public-space-settings"]') as HTMLElement);
    expect(path).toBe("/spaces/s2/settings/general");
  });

  it("shows a load failure for the public spaces list", () => {
    spaces = { data: undefined, isLoading: false, isError: true };
    draw();
    expect(q('[data-testid="admin-public-spaces-failed"]')).toBeTruthy();
    expect(q('[data-testid="admin-public-spaces-empty"]')).toBeFalsy();
    click(q('[data-testid="admin-public-spaces-failed-retry"]')!);
    expect(spacesRefetch).toHaveBeenCalledTimes(1);
  });

  it("lists the pages public on their own, with their space, and opens a page from its row", () => {
    draw();
    const rows = qa('[data-testid="admin-public-page-row"]');
    expect(rows.map((r) => r.textContent)).toEqual(["Release notesTeamadminPublic.pagesOpen"]);
    click(rows[0]!.querySelector('[data-testid="admin-public-page-open"]') as HTMLElement);
    expect(path).toBe("/p/p1");
  });

  it("shows a load failure for the public pages list", () => {
    pages = { data: undefined, isLoading: false, isError: true };
    draw();
    expect(q('[data-testid="admin-public-pages-failed"]')).toBeTruthy();
    expect(q('[data-testid="admin-public-pages-empty"]')).toBeFalsy();
    click(q('[data-testid="admin-public-pages-failed-retry"]')!);
    expect(pagesRefetch).toHaveBeenCalledTimes(1);
  });

  it("notes when a list was truncated at the server's cap", () => {
    draw();
    expect(q('[data-testid="admin-public-spaces-truncated"]')).toBeFalsy();
    expect(q('[data-testid="admin-public-pages-truncated"]')).toBeFalsy();
    act(() => root.unmount());
    host.remove();
    spaces = { ...spaces, data: { ...spaces.data!, truncated: true } };
    pages = { ...pages, data: { ...pages.data!, truncated: true } };
    draw();
    expect(q('[data-testid="admin-public-spaces-truncated"]')?.textContent).toBe("adminPublic.listTruncated");
    expect(q('[data-testid="admin-public-pages-truncated"]')?.textContent).toBe("adminPublic.listTruncated");
  });

  it("shows an empty state for an empty list", () => {
    spaces = { data: { spaces: [], truncated: false }, isLoading: false, isError: false };
    draw();
    expect(q('[data-testid="admin-public-spaces-empty"]')).toBeTruthy();
  });

  it("marks listed spaces unreachable when the master switch is off", () => {
    draw();
    expect(q('[data-testid="admin-public-spaces-surface-off"]')).toBeFalsy();
    expect(q('[data-testid="admin-public-pages-surface-off"]')).toBeFalsy();
    act(() => root.unmount());
    host.remove();
    surfaceOn = false;
    draw();
    expect(q('[data-testid="admin-public-spaces-surface-off"]')).toBeTruthy();
    expect(q('[data-testid="admin-public-pages-surface-off"]')).toBeTruthy();
  });

  it("stages an added host until Save, which sends the whole list", async () => {
    draw();
    expect(q('[data-testid="embed-save"]'), "no save bar before a change").toBeFalsy();
    type(q('[data-testid="embed-host-input"]') as HTMLInputElement, "https://Vimeo.com/some/path");
    click(q('[data-testid="embed-host-add"]')!);
    expect(qa('[data-testid="embed-host-item"]').map((r) => r.textContent)).toEqual(["youtube.com", "vimeo.com"]);
    expect(saveHosts, "not saved yet").not.toHaveBeenCalled();
    expect(q('[data-testid="embed-save"]')).toBeTruthy();
    await act(async () => { q('[data-testid="embed-save-save"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(saveHosts).toHaveBeenCalledWith(["youtube.com", "vimeo.com"]);
  });

  it("restores a removed host on Cancel", () => {
    draw();
    click(q('[data-testid="embed-host-remove"]')!);
    expect(qa('[data-testid="embed-host-item"]')).toHaveLength(0);
    click(q('[data-testid="embed-save-cancel"]')!);
    expect(qa('[data-testid="embed-host-item"]').map((r) => r.textContent)).toEqual(["youtube.com"]);
    expect(saveHosts).not.toHaveBeenCalled();
  });
});
