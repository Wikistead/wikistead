// @vitest-environment happy-dom
// The edit surface offers two display modes, Live and Source. Reading is view mode, and hiding the
// Markdown marks is a personal setting layered on Live. These tests cover the stored-preference
// migration, the switcher's two options, and how hide-marks reaches the editor (and steps aside for vim).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../notifications/useNotifications", () => ({
  useWatchState: () => ({ data: undefined, isPending: false }),
  useToggleWatch: () => ({ mutate: () => {}, isPending: false }),
}));

const { migrateStoredMode, readLocalMode, editorDisplayMode, nextEditMode, DISPLAYMODE_LS } = await import("./display-mode-prefs");
const { PageHeaderActions, overflowItems } = await import("./PageControls");

const noop = () => {};

describe("a stored display mode migrates onto Live / Source", () => {
  it.each([
    ["live", { mode: "live", hideMarks: false }],
    ["source", { mode: "source", hideMarks: false }],
    ["reading", { mode: "live", hideMarks: false }], // reading → Live (reading is view mode now)
    ["wysiwyg", { mode: "live", hideMarks: true }], // WYSIWYG → Live + hide marks
    ["junk", { mode: "live", hideMarks: false }],
    [null, { mode: "live", hideMarks: false }],
  ] as const)("%s → %o", (raw, want) => {
    expect(migrateStoredMode(raw)).toEqual(want);
  });

  it("is idempotent because the migrated mode maps to itself", () => {
    for (const raw of ["live", "source", "reading", "wysiwyg", "junk", null]) {
      const once = migrateStoredMode(raw);
      expect(migrateStoredMode(once.mode)).toEqual({ mode: once.mode, hideMarks: false });
    }
  });

  describe("this device's localStorage copy", () => {
    beforeEach(() => { localStorage.clear(); });

    it("rewrites a legacy WYSIWYG to Live once and reports hide-marks once", () => {
      localStorage.setItem(DISPLAYMODE_LS, "wysiwyg");
      expect(readLocalMode()).toEqual({ mode: "live", migratedHideMarks: true });
      expect(localStorage.getItem(DISPLAYMODE_LS)).toBe("live");
      expect(readLocalMode(), "second read: nothing left to migrate").toEqual({ mode: "live", migratedHideMarks: false });
    });

    it("rewrites a legacy Reading to Live", () => {
      localStorage.setItem(DISPLAYMODE_LS, "reading");
      expect(readLocalMode()).toEqual({ mode: "live", migratedHideMarks: false });
      expect(localStorage.getItem(DISPLAYMODE_LS)).toBe("live");
    });

    it("leaves a current value and writes nothing for an empty store", () => {
      localStorage.setItem(DISPLAYMODE_LS, "source");
      expect(readLocalMode().mode).toBe("source");
      expect(localStorage.getItem(DISPLAYMODE_LS)).toBe("source");
      localStorage.clear();
      expect(readLocalMode().mode).toBe("live");
      expect(localStorage.getItem(DISPLAYMODE_LS)).toBeNull();
    });
  });

  it("Ctrl+Alt+E cycles between the two modes only", () => {
    expect(nextEditMode("live")).toBe("source");
    expect(nextEditMode("source")).toBe("live");
  });
});

describe("hide marks reaches the editor as a flag on Live", () => {
  it("hide marks on + Live renders the hidden-marks rendering (the former WYSIWYG)", () => {
    expect(editorDisplayMode("live", true, false)).toBe("wysiwyg");
  });
  it("hide marks off leaves Live as Live", () => {
    expect(editorDisplayMode("live", false, false)).toBe("live");
  });
  it("Source is never changed by hide marks", () => {
    expect(editorDisplayMode("source", true, false)).toBe("source");
  });
  it("ignores hide marks while vim is on", () => {
    expect(editorDisplayMode("live", true, true)).toBe("live");
    expect(editorDisplayMode("source", true, true)).toBe("source");
  });
});

function renderHeader(props: Record<string, unknown>): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    createRoot(host).render(createElement(PageHeaderActions, { canEdit: true, editing: true, onEdit: noop, onDone: noop, ...props } as Parameters<typeof PageHeaderActions>[0]));
  });
  return host;
}

describe("the header switcher shows Live and Source only", () => {
  it("the segment carries exactly two options, each with its visible name", () => {
    const host = renderHeader({ displayMode: "live", onSetDisplayMode: noop, onToggleVim: noop, vim: false });
    const opts = Array.from(host.querySelectorAll('[data-testid^="displaymode-"]')).map((e) => e.getAttribute("data-testid"));
    expect(opts.filter((id) => id !== "displaymode-segment")).toEqual(["displaymode-live", "displaymode-source"]);
    expect(host.querySelector('[data-testid="displaymode-live"]')!.textContent).toContain("page.modeLive");
    expect(host.querySelector('[data-testid="displaymode-source"]')!.textContent).toContain("page.modeSource");
  });

  it("the vim toggle is live (not disabled) next to either mode", () => {
    for (const displayMode of ["live", "source"]) {
      const onToggleVim = vi.fn();
      const host = renderHeader({ displayMode, onSetDisplayMode: noop, onToggleVim, vim: true });
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="vim-toggle"]')!;
      expect(btn.getAttribute("aria-disabled")).toBeNull();
      act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      expect(onToggleVim, `vim toggles in ${displayMode}`).toHaveBeenCalledOnce();
    }
  });

  it("the folded (phone) ⋯ submenu offers the same two modes", () => {
    const items = overflowItems({ canEdit: true, editing: true, onEdit: noop, onDone: noop, onSetDisplayMode: noop, displayMode: "live" } as Parameters<typeof overflowItems>[0], (k: string) => k, undefined, { folded: true });
    const modes = items.find((i) => i.testId === "displaymode-menu");
    expect(modes?.children?.map((c) => c.value)).toEqual(["mode:live", "mode:source"]);
  });
});
