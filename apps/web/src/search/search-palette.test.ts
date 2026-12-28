// @vitest-environment happy-dom
//
// The search palette: an empty query lists recently opened pages (each re-validated through the
// view-gated page read) and the command list. `>` narrows to commands, and the trigger names the chord
// per OS; the preview split only exists on a wide viewport. Rendered for real (react-dom + happy-dom,
// the real cmdk + Radix dialog), with the data layer mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { ApiError } = await vi.importActual<typeof import("../data/apiClient")>("../data/apiClient");

type PageAnswer = { data?: { id: string; title: string }; error?: unknown };
let pageAnswers: Record<string, PageAnswer>;
let adminSurfaces: string[];
let spaceCapability: "view" | "edit" | "manage";
let wideViewport: boolean;
let coarsePointer = false;
let navigateSpy: ReturnType<typeof vi.fn>;
let setThemeSpy: ReturnType<typeof vi.fn>;
let searchCalls: string[];
let noHits = false;
let searchError: unknown = null;
let retrySpy: ReturnType<typeof vi.fn>;
let usePageCalls: string[];
let pathname: string;

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("react-router-dom", () => ({ useNavigate: () => navigateSpy, useLocation: () => ({ pathname }) }));
vi.mock("@tanstack/react-query", () => ({
  useQueries: ({ queries }: { queries: { queryKey: [string, string] }[] }) =>
    queries.map(({ queryKey }) => {
      const a = pageAnswers[queryKey[1]] ?? {};
      return { data: a.data, error: a.error ?? null, isError: a.error != null };
    }),
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "tok", tenantId: "t1", sub: "alice" }) }));
vi.mock("../app/ActiveSpace", () => ({ useActiveSpace: () => ({ activeSpaceId: "s1", setActiveSpaceId: vi.fn() }) }));
vi.mock("../app/ThemeProvider", () => ({ useTheme: () => ({ theme: "light", setTheme: setThemeSpy }) }));
vi.mock("../sidebar/TemplatePickerDialog", () => ({ TemplatePickerDialog: () => null }));
vi.mock("./PublishedBodyPreview", () => ({ PublishedBodyPreview: () => null }));
vi.mock("../app/PageMeta", () => ({ PageMeta: () => null }));
vi.mock("../ui/SpaceIcon", () => ({ SpaceIcon: () => null }));
vi.mock("../ui/toast", () => ({ notify: { error: vi.fn() } }));
vi.mock("../data/queries", () => {
  const q = (data: unknown) => ({ data, isError: false, isFetching: false, refetch: vi.fn() });
  return {
    useSearch: (term: string) => { searchCalls.push(term); if (term && searchError) return { data: undefined, isError: true, error: searchError, isFetching: false, refetch: retrySpy }; return q(term && !noHits ? [{ id: "hit1", title: "Hit one", spaceId: "s1", snippet: "" }] : []); },
    useResolvedSpaces: () => q({}),
    useResolvedSpaceState: () => ({ data: { id: "s1", name: "S", capability: spaceCapability }, isError: false, isPending: false, refetch: vi.fn() }),
    usePage: (id: string) => { usePageCalls.push(id); return q(id ? { id, title: `Page ${id}`, published: true } : undefined); },
    usePublished: () => q(undefined),
    useGuestPublished: () => q(undefined),
    useAdminSurfaces: () => q(adminSurfaces),
    useCreatePage: () => ({ mutate: vi.fn(), isPending: false }),
    useAccountSettings: () => q(undefined),
  };
});

const { SearchModal } = await import("./SearchModal");
const { SearchBox } = await import("./SearchBox");
const { recordRecentPage, readRecentPages, recentPagesKey } = await import("./commands");

const KEY = recentPagesKey("t1", "alice");
let host: HTMLDivElement;
let root: Root;

function installMatchMedia() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 1100px") ? wideViewport : query.includes("pointer: coarse") ? coarsePointer : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function draw(props: Partial<Parameters<typeof SearchModal>[0]> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(SearchModal, { open: true, onOpenChange: vi.fn(), ...props }));
  });
}

function typeQuery(text: string) {
  const input = document.querySelector('[data-testid="search-input"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const commandIds = () => Array.from(document.querySelectorAll('[data-testid="search-command"]')).map((e) => e.getAttribute("data-command"));
const recentTitles = () => Array.from(document.querySelectorAll('[data-testid="search-recent-item"]')).map((e) => e.textContent);

beforeEach(() => {
  localStorage.clear();
  pageAnswers = {};
  adminSurfaces = [];
  spaceCapability = "edit";
  wideViewport = true;
  coarsePointer = false;
  navigateSpy = vi.fn();
  setThemeSpy = vi.fn();
  searchCalls = [];
  noHits = false;
  searchError = null;
  retrySpy = vi.fn();
  usePageCalls = [];
  pathname = "/";
  installMatchMedia();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
});

describe("shows only recent pages for an empty query", () => {
  it("lists recent pages with current server titles and no command list", () => {
    recordRecentPage(KEY, "p2");
    recordRecentPage(KEY, "p1");
    pageAnswers = { p1: { data: { id: "p1", title: "Fresh one" } }, p2: { data: { id: "p2", title: "Fresh two" } } };
    draw();
    expect(recentTitles()).toEqual(["Fresh one", "Fresh two"]);
    expect(document.querySelector('[data-testid="search-recents"]')!.textContent).toContain("search.recentPages");
    expect(document.querySelector('[data-testid="search-commands"]')).toBeNull();
    expect(commandIds()).toEqual([]);
    expect(searchCalls.every((t) => t === ""), "an empty query never hits the search route").toBe(true);
  });

  it("never shows a recent page the server refuses, and drops it from storage", () => {
    recordRecentPage(KEY, "gone");
    recordRecentPage(KEY, "ok");
    pageAnswers = { ok: { data: { id: "ok", title: "Visible" } }, gone: { error: new ApiError(404, "/pages/gone", "not found") } };
    draw();
    expect(recentTitles()).toEqual(["Visible"]);
    expect(readRecentPages(KEY)).toEqual(["ok"]);
  });

  it("a recent page whose read failed for another reason is hidden but kept", () => {
    recordRecentPage(KEY, "flaky");
    pageAnswers = { flaky: { error: new ApiError(503, "/pages/flaky", "down") } };
    draw();
    expect(recentTitles()).toEqual([]);
    expect(document.querySelector('[data-testid="search-recents"]')).toBeNull();
    expect(readRecentPages(KEY)).toEqual(["flaky"]);
  });

  it("a pending read renders no row at all", () => {
    recordRecentPage(KEY, "slow");
    draw();
    expect(recentTitles()).toEqual([]);
    expect(document.querySelector('[data-testid="search-recents"]')).toBeNull();
  });

  it("gates new-page on an editable space and admin on an open admin surface", () => {
    spaceCapability = "view";
    adminSurfaces = ["members"];
    draw();
    typeQuery(">");
    expect(commandIds()).not.toContain("new-page");
    expect(commandIds()).not.toContain("new-page-from-template");
    expect(commandIds()).toContain("admin");
  });

  it("choosing a command navigates through the existing route", () => {
    draw();
    typeQuery(">");
    const row = document.querySelector('[data-command="recent-changes"]') as HTMLElement;
    act(() => { row.click(); });
    expect(navigateSpy).toHaveBeenCalledWith("/changes");
  });

  it("the theme command switches to the other theme", () => {
    draw();
    typeQuery(">");
    act(() => { (document.querySelector('[data-command="toggle-theme"]') as HTMLElement).click(); });
    expect(setThemeSpy).toHaveBeenCalledWith("dark");
  });

  it("the guest surface shows no palette (no member routes, no history)", () => {
    recordRecentPage(KEY, "p1");
    pageAnswers = { p1: { data: { id: "p1", title: "One" } } };
    draw({ guestToken: "guest-tok", onNavigate: vi.fn() });
    expect(document.querySelector('[data-testid="search-commands"]')).toBeNull();
    expect(document.querySelector('[data-testid="search-recents"]')).toBeNull();
  });
});

describe("the `>` hint", () => {
  const hint = () => document.querySelector('[data-testid="search-commands-hint"]');
  it("shows one muted hint on desktop, with no command list", () => {
    draw();
    expect(hint()!.textContent).toBe("search.commandsHint");
    expect(commandIds()).toEqual([]);
  });
  it("shows neither commands nor the hint on a touch screen, yet `>` still lists commands", () => {
    coarsePointer = true;
    installMatchMedia();
    draw();
    expect(hint()).toBeNull();
    expect(commandIds()).toEqual([]);
    typeQuery(">");
    expect(commandIds().length).toBe(7);
    expect(hint()).toBeNull();
  });
  it("shows neither on a narrow viewport", () => {
    wideViewport = false;
    installMatchMedia();
    draw();
    expect(hint()).toBeNull();
    expect(commandIds()).toEqual([]);
  });
  it("is not drawn in commands mode, and never on the guest surface", () => {
    draw();
    typeQuery(">");
    expect(hint()).toBeNull();
    act(() => root.unmount()); host.remove();
    draw({ guestToken: "guest-tok", onNavigate: vi.fn() });
    expect(hint()).toBeNull();
  });
});

describe("> filters to commands", () => {
  it("shows only commands, and narrows them by the term", () => {
    recordRecentPage(KEY, "p1");
    pageAnswers = { p1: { data: { id: "p1", title: "One" } } };
    draw();
    typeQuery(">");
    expect(document.querySelector('[data-testid="search-recents"]')).toBeNull();
    expect(document.querySelector('[data-testid="search-item"]')).toBeNull();
    expect(commandIds().length).toBe(7);
    typeQuery(">theme");
    expect(commandIds()).toEqual(["toggle-theme"]);
    typeQuery(">zzzz");
    expect(commandIds()).toEqual([]);
    expect(document.querySelector('[data-testid="search-no-commands"]')).not.toBeNull();
  });

  it("an ordinary query still shows the server's search results, not the palette", async () => {
    vi.useFakeTimers();
    try {
      draw();
      typeQuery("hit");
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(document.querySelector('[data-testid="search-commands"]')).toBeNull();
      expect(document.querySelectorAll('[data-testid="search-item"]').length).toBe(1);
      expect(searchCalls).toContain("hit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("on the guest surface > is just a search character", async () => {
    vi.useFakeTimers();
    try {
      draw({ guestToken: "guest-tok", onNavigate: vi.fn() });
      typeQuery(">x");
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(searchCalls).toContain(">x");
      expect(document.querySelector('[data-testid="search-commands"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("width and preview split", () => {
  it("widens the modal and shows the preview pane on a wide viewport (>=1100px)", () => {
    wideViewport = true;
    draw();
    expect(document.querySelector('[data-testid="search-preview"]')).not.toBeNull();
    const dialog = document.querySelector('[data-testid="search-dialog"]')!;
    expect(dialog.getAttribute("data-wide")).toBe("true");
    // Grows with the viewport, and its height is fixed by the viewport (not by the preview's content).
    expect(dialog.className).toContain("sm:max-w-[min(80vw,1280px)]");
    expect(dialog.className).toContain("h-[min(75dvh,900px)]");
  });

  it("lets the list span the width with no preview pane on a wide viewport with no hits", async () => {
    vi.useFakeTimers();
    try {
      wideViewport = true;
      noHits = true;
      draw();
      typeQuery("nothing");
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(document.body.textContent).toContain("search.noResults");
      expect(document.querySelector('[data-testid="search-preview"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps the modal at 720px with no preview pane or preview fetch on a narrow viewport", () => {
    wideViewport = false;
    recordRecentPage(KEY, "p1");
    pageAnswers = { p1: { data: { id: "p1", title: "One" } } };
    draw();
    expect(document.querySelector('[data-testid="search-preview"]')).toBeNull();
    const dialog = document.querySelector('[data-testid="search-dialog"]')!;
    expect(dialog.className).toContain("sm:max-w-[720px]");
    expect(dialog.className).not.toContain("1280px");
    expect(dialog.className).toContain("h-[min(70dvh,520px)]");
    expect(usePageCalls.every((id) => id === ""), "no preview read below the wide cut").toBe(true);
  });
});

describe("trigger shortcut hint", () => {
  function drawBox(nav: { platform?: string; userAgentData?: { platform: string } }) {
    vi.stubGlobal("navigator", { ...navigator, userAgent: "test", ...nav });
    host = document.createElement("div");
    document.body.appendChild(host);
    act(() => {
      root = createRoot(host);
      root.render(createElement(SearchBox));
    });
    return document.querySelector('[data-testid="search-shortcut"]')?.textContent;
  }
  afterEach(() => vi.unstubAllGlobals());

  it("shows ⌘K on a Mac", () => {
    expect(drawBox({ userAgentData: { platform: "macOS" } })).toBe("⌘K");
  });
  it("shows Ctrl K elsewhere", () => {
    expect(drawBox({ platform: "Win32" })).toBe("Ctrl K");
  });
  it("both Ctrl+K and ⌘K open the modal", () => {
    drawBox({ platform: "Linux x86_64" });
    expect(document.querySelector('[data-testid="search-input"]')).toBeNull();
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyK", key: "k", metaKey: true, bubbles: true })); });
    expect(document.querySelector('[data-testid="search-input"]')).not.toBeNull();
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = "";
    drawBox({ platform: "MacIntel" });
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyK", key: "k", ctrlKey: true, bubbles: true })); });
    expect(document.querySelector('[data-testid="search-input"]')).not.toBeNull();
  });
  it("records a visited page the server answered, scoped to the user", () => {
    pathname = "/p/abc";
    drawBox({ platform: "Win32" });
    expect(readRecentPages(KEY)).toEqual(["abc"]);
    expect(localStorage.getItem(KEY), "no title reaches storage").not.toContain("Page abc");
  });
});

describe("a failed search", () => {
  const search = async () => {
    vi.useFakeTimers();
    try {
      draw();
      typeQuery("roadmap");
      await act(async () => { vi.advanceTimersByTime(300); });
    } finally {
      vi.useRealTimers();
    }
    return document.querySelector('[data-testid="search-failed"]');
  };
  const searchDown = () => Object.assign(new ApiError(503, "/search", "search is unavailable"), { code: "search_unavailable" });

  it("says search is unavailable while the engine is down, never that nothing matched, and offers a retry", async () => {
    searchError = searchDown();
    const failed = await search();
    expect(failed?.textContent).toContain("errors.searchUnavailable");
    expect(document.body.textContent).not.toContain("search.noResults");
    act(() => { (document.querySelector('[data-testid="search-failed-retry"]') as HTMLElement).click(); });
    expect(retrySpy).toHaveBeenCalledTimes(1);
  });

  it("keeps the general wording for any other failure", async () => {
    searchError = new ApiError(500, "/search", "boom");
    const failed = await search();
    expect(failed?.textContent).toContain("common.loadFailed");
    expect(failed?.textContent).not.toContain("errors.searchUnavailable");
  });
});
