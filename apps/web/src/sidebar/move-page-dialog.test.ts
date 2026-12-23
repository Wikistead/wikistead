// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

type Opts = { onSuccess?: () => void; onError?: (e: unknown) => void };
const h = vi.hoisted(() => ({
  roster: [] as { id: string; name: string; capability?: string; homePageId?: string | null }[],
  hits: [] as { id: string; tenantId: string; spaceId: string; title: string }[],
  searchError: false,
  rosterError: false,
  rosterRefetch: vi.fn(),
  moveMutate: vi.fn(),
  lastChild: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string, o?: Record<string, string>) => (o ? `${k}:${Object.values(o).join("|")}` : k) }),
}));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok" }) }));
vi.mock("./lazy-tree", () => ({ lastVisibleChildId: h.lastChild }));
vi.mock("../ui/toast", () => ({ notify: { success: h.success, error: h.error } }));
vi.mock("../data/queries", () => ({
  useSpacesPage: () => ({ data: h.rosterError ? undefined : { spaces: h.roster, hasMore: false }, isError: h.rosterError, refetch: h.rosterRefetch }),
  useSpaceNameSearch: () => ({ data: undefined, isError: false, refetch: vi.fn() }),
  useSearch: (q: string) => ({ data: q.trim() ? h.hits : undefined, isError: q.trim() !== "" && h.searchError, refetch: vi.fn() }),
  useMovePage: () => ({ mutate: h.moveMutate, isPending: false, variables: undefined }),
}));

const { MovePageDialog, buildMoveDestinations, isSelfOrDescendant, moveErrorKey } = await import("./MovePageDialog");

// p1 is moved. p1 > p1a > p1b are its subtree. p2 (home) and p3 are elsewhere in the same space.
const pages = [
  { id: "p1", spaceId: "s1", parentId: "p3", title: "Moved" },
  { id: "p1a", spaceId: "s1", parentId: "p1", title: "Child" },
  { id: "p1b", spaceId: "s1", parentId: "p1a", title: "Grandchild" },
  { id: "p2", spaceId: "s1", parentId: null, title: "Home" },
  { id: "p3", spaceId: "s1", parentId: null, title: "Parent" },
  { id: "p4", spaceId: "s1", parentId: null, title: "Sibling" },
];
const spaces = [
  { id: "s1", name: "Here", capability: "edit" as const, homePageId: "p2" },
  { id: "s2", name: "Writable", capability: "edit" as const },
  { id: "s3", name: "Managed", capability: "manage" as const },
  { id: "s4", name: "ReadOnly", capability: "view" as const },
];
const source = { pageId: "p1", spaceId: "s1", title: "Moved", parentId: "p3" };
const build = (over: Partial<Parameters<typeof buildMoveDestinations>[0]> = {}) =>
  buildMoveDestinations({ source, query: "", pages, spaces, acrossSpaces: true, topLevelLabel: "Top", untitled: "Untitled", ...over });

describe("destination rules", () => {
  it("excludes the page itself and its known descendants", () => {
    const parentOf = new Map(pages.map((p) => [p.id, p.parentId] as const));
    expect(isSelfOrDescendant("p1", "p1", parentOf)).toBe(true);
    expect(isSelfOrDescendant("p1b", "p1", parentOf)).toBe(true);
    expect(isSelfOrDescendant("p4", "p1", parentOf)).toBe(false);
    expect(build().here.map((d) => d.key)).toEqual(["top:s1", "page:p3", "page:p4"]);
  });

  it("never offers the space home (a leaf), and marks the current parent as current", () => {
    const here = build().here;
    expect(here.some((d) => d.key === "page:p2")).toBe(false);
    expect(here.find((d) => d.key === "page:p3")?.current).toBe(true);
    expect(here.find((d) => d.key === "top:s1")?.current).toBe(false);
    expect(build({ source: { ...source, parentId: null } }).here.find((d) => d.key === "top:s1")?.current).toBe(true);
  });

  it("offers other spaces at top level only, where the caller may write and never the source", () => {
    expect(build().elsewhere.map((d) => [d.key, d.parentId])).toEqual([["space:s2", null], ["space:s3", null]]);
  });

  it("no other spaces unless the caller may move across spaces", () => {
    expect(build({ acrossSpaces: false }).elsewhere).toEqual([]);
  });

  it("a query narrows both lists by name", () => {
    const r = build({ query: "sib" });
    expect(r.here.map((d) => d.key)).toEqual(["page:p4"]);
    expect(r.elsewhere).toEqual([]);
    expect(build({ query: "manag" }).elsewhere.map((d) => d.key)).toEqual(["space:s3"]);
  });

  it("maps rejections to user-facing messages", () => {
    expect(moveErrorKey({ status: 403 })).toBe("sidebar.moveForbidden");
    expect(moveErrorKey({ status: 400 })).toBe("sidebar.moveInvalid");
    expect(moveErrorKey({ status: 409 })).toBe("sidebar.moveConflict");
    expect(moveErrorKey(new Error("network"))).toBe("toast.actionFailed");
  });
});

let root: Root | undefined;
beforeEach(() => {
  h.lastChild.mockResolvedValue(null);
  h.roster = spaces;
  h.hits = [];
  h.searchError = false;
  h.rosterError = false;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function open(over: { acrossSpaces?: boolean; onClose?: () => void } = {}): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(MovePageDialog, { source, knownPages: pages, acrossSpaces: over.acrossSpaces ?? true, onClose: over.onClose ?? (() => {}) }));
  });
  const dlg = document.querySelector<HTMLElement>('[data-testid="move-dialog"]');
  if (!dlg) throw new Error("the move dialog did not open");
  return dlg;
}

const dests = (dlg: HTMLElement) => Array.from(dlg.querySelectorAll<HTMLElement>('[data-testid="move-destination"]')).map((d) => d.getAttribute("data-dest"));

async function type(dlg: HTMLElement, text: string) {
  const input = dlg.querySelector<HTMLInputElement>('[data-testid="move-search"]')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the move dialog", () => {
  it("lists this space's destinations, then other writable spaces", async () => {
    const dlg = await open();
    expect(dests(dlg)).toEqual(["top:s1", "page:p3", "page:p4", "space:s2", "space:s3"]);
    expect(dlg.querySelector('[data-dest="page:p3"]')!.getAttribute("aria-disabled"), "the current location is selectable").toBe("true");
  });

  it("moves to the END of the picked page's children through the move route, then closes", async () => {
    h.moveMutate.mockImplementation((_a: unknown, o?: Opts) => o?.onSuccess?.());
    h.lastChild.mockResolvedValue("p4-last");
    const onClose = vi.fn();
    const dlg = await open({ onClose });
    await act(async () => { dlg.querySelector<HTMLElement>('[data-dest="page:p4"]')!.click(); });
    expect(h.lastChild).toHaveBeenCalledWith({ token: "tok", spaceId: "s1", parentId: "p4", excludeId: "p1" });
    expect(h.moveMutate).toHaveBeenCalledWith(
      { pageId: "p1", fromSpaceId: "s1", toSpaceId: "s1", parentId: "p4", afterId: "p4-last" }, expect.anything());
    expect(h.success).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("another space means the end of its top level", async () => {
    h.lastChild.mockResolvedValue("s3-root-last");
    const dlg = await open();
    await act(async () => { dlg.querySelector<HTMLElement>('[data-dest="space:s3"]')!.click(); });
    expect(h.lastChild).toHaveBeenCalledWith({ token: "tok", spaceId: "s3", parentId: null, excludeId: "p1" });
    expect(h.moveMutate).toHaveBeenCalledWith(
      { pageId: "p1", fromSpaceId: "s1", toSpaceId: "s3", parentId: null, afterId: "s3-root-last" }, expect.anything());
  });

  it("an empty destination has no anchor, so the page lands as its only child", async () => {
    const dlg = await open();
    await act(async () => { dlg.querySelector<HTMLElement>('[data-dest="page:p4"]')!.click(); });
    expect((h.moveMutate.mock.calls[0]![0] as { afterId: string | null }).afterId).toBeNull();
  });

  it("reports a destination whose children cannot be read and does not move", async () => {
    h.lastChild.mockRejectedValue(Object.assign(new Error("x"), { status: 403 }));
    const dlg = await open();
    await act(async () => { dlg.querySelector<HTMLElement>('[data-dest="page:p4"]')!.click(); });
    expect(h.moveMutate).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalledWith("sidebar.moveForbidden");
  });

  it("the current location does not fire a move", async () => {
    const dlg = await open();
    await act(async () => { dlg.querySelector<HTMLElement>('[data-dest="page:p3"]')!.click(); });
    expect(h.moveMutate).not.toHaveBeenCalled();
  });

  it("picks the highlighted destination with ArrowDown + Enter", async () => {
    const dlg = await open();
    const input = dlg.querySelector<HTMLInputElement>('[data-testid="move-search"]')!;
    const key = (k: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    // cmdk highlights "top:s1" first, and one ArrowDown skips the disabled p3 to land on p4
    await act(async () => { key("ArrowDown"); });
    await act(async () => { key("Enter"); });
    expect(h.moveMutate).toHaveBeenCalledTimes(1);
    expect((h.moveMutate.mock.calls[0]![0] as { parentId: string | null }).parentId).toBe("p4");
  });

  it("a 403 says the destination is not writable, and the dialog stays open", async () => {
    h.moveMutate.mockImplementation((_a: unknown, o?: Opts) => o?.onError?.({ status: 403 }));
    const onClose = vi.fn();
    const dlg = await open({ onClose });
    await act(async () => { dlg.querySelector<HTMLElement>('[data-dest="page:p4"]')!.click(); });
    expect(h.error).toHaveBeenCalledWith("sidebar.moveForbidden");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("joins this space's search hits to the list and reports a failed search", async () => {
    h.hits = [{ id: "deep", tenantId: "t", spaceId: "s1", title: "Deep page" }, { id: "x", tenantId: "t", spaceId: "s9", title: "Deep elsewhere" }];
    const dlg = await open();
    await type(dlg, "deep");
    expect(dests(dlg)).toEqual(["page:deep"]);
    h.searchError = true;
    await type(dlg, "deeper");
    expect(dlg.querySelector('[data-testid="move-search-failed"]')).not.toBeNull();
    expect(dlg.querySelector('[data-testid="move-no-match"]'), "a failed search read as no match").toBeNull();
  });

  it("a failed spaces read offers no destination and a retry", async () => {

    h.rosterError = true;
    const dlg = await open();
    expect(dlg.querySelector('[data-testid="move-roster-failed"]'), "a failed spaces read went unreported").not.toBeNull();
    expect(dests(dlg), "destinations offered without the rules that filter them").toEqual([]);
    expect(dlg.querySelector('[data-testid="move-no-match"]'), "a load failure read as no match").toBeNull();
    await type(dlg, "matches-nothing");
    expect(dlg.querySelector('[data-testid="move-no-match"]'), "a load failure read as no match (with a query)").toBeNull();
    await act(async () => { dlg.querySelector<HTMLButtonElement>('[data-testid="move-roster-failed"] button')!.click(); });
    expect(h.rosterRefetch).toHaveBeenCalled();
    expect(h.moveMutate).not.toHaveBeenCalled();
  });
});
