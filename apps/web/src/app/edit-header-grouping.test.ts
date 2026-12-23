// @vitest-environment happy-dom
// The edit header groups the Live/Source segment and the Vim toggle in one bordered group. Header
// tooltips open below the row, and buttons with visible text have no tooltip.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../notifications/useNotifications", () => ({
  useWatchState: () => ({ data: undefined, isPending: false }),
  useToggleWatch: () => ({ mutate: () => {}, isPending: false }),
}));

const { PageHeaderActions, HeaderButton } = await import("./PageControls");
const { installTooltipHost } = await import("../ui/tooltip-host");

const noop = () => {};

function render(el: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { createRoot(host).render(el); });
  return host;
}
const editHeader = (props: Record<string, unknown> = {}) => render(createElement(PageHeaderActions, {
  canEdit: true, editing: true, onEdit: noop, onDone: noop, displayMode: "live", onSetDisplayMode: noop,
  onToggleVim: noop, vim: false, onPublish: noop, canPublish: true, onShare: noop, onHistory: noop, ...props,
} as Parameters<typeof PageHeaderActions>[0]));

describe("the writing controls are one group", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it("the mode segment and the Vim toggle sit inside one bordered group", () => {
    const host = editHeader();
    const group = host.querySelector('[data-testid="writing-controls"]')!;
    expect(group, "the group exists").not.toBeNull();
    expect(group.className).toContain("border-border");
    expect(group.querySelector('[data-testid="displaymode-segment"]')).not.toBeNull();
    expect(group.querySelector('[data-testid="vim-toggle"]')).not.toBeNull();
    // the inner segment drops its own frame so the two borders don't double
    expect(group.querySelector('[role="radiogroup"]')!.className).toContain("border-0");
  });

  it("no free-standing divider sits between the group and the icon buttons", () => {
    const host = editHeader();
    const kids = Array.from(host.querySelector('[data-testid="page-header-actions"]')!.children);
    expect(kids.some((k) => k.tagName === "SPAN" && k.className.includes("w-px"))).toBe(false);
  });

  it("the Vim toggle reports and flips its state", () => {
    const onToggleVim = vi.fn();
    const host = editHeader({ onToggleVim, vim: true });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="vim-toggle"]')!;
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onToggleVim).toHaveBeenCalledOnce();
  });

  it("explains and ignores clicks when vim is forced off on touch", () => {
    const onToggleVim = vi.fn();
    const host = editHeader({ onToggleVim, vimForcedOff: true });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="vim-toggle"]')!;
    expect(btn.disabled, "aria-disabled, not native disabled, so the tooltip can fire").toBe(false);
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(btn.getAttribute("data-tip")).toBe("page.vimTouchDisabled");
    act(() => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onToggleVim).not.toHaveBeenCalled();
  });

  it("with only one of the two, the group still renders (and with neither, nothing)", () => {
    expect(editHeader({ onToggleVim: undefined }).querySelector('[data-testid="writing-controls"] [data-testid="vim-toggle"]')).toBeNull();
    expect(editHeader({ onToggleVim: undefined, onSetDisplayMode: undefined }).querySelector('[data-testid="writing-controls"]')).toBeNull();
  });
});

describe("header tooltips", () => {
  beforeEach(() => { document.body.innerHTML = ""; vi.useRealTimers(); });

  it("gives tooltips to icon buttons only", () => {
    const host = editHeader();
    expect(host.querySelector('[data-testid="publish-page"]')!.hasAttribute("data-tip")).toBe(false);
    expect(host.querySelector('[data-testid="view-toggle"]')!.hasAttribute("data-tip")).toBe(false);
    expect(host.querySelector('[data-testid="history-toggle"]')!.getAttribute("data-tip")).toBe("page.history");
    const lone = render(createElement(HeaderButton, { label: "Publish", testId: "x", text: "Publish" }));
    expect(lone.querySelector("button")!.hasAttribute("data-tip")).toBe(false);
  });

  it("the header group asks for tooltips below", () => {
    const host = editHeader();
    expect(host.querySelector('[data-testid="page-header-actions"]')!.getAttribute("data-tip-side")).toBe("bottom");
  });

  it("opens tooltips below inside data-tip-side=bottom, even with room above", () => {
    vi.useFakeTimers();
    installTooltipHost();
    const row = document.createElement("div");
    row.dataset.tipSide = "bottom";
    const btn = document.createElement("button");
    btn.dataset.tip = "History";
    row.appendChild(btn);
    document.body.appendChild(row);
    // a button well below the top of the viewport: the default placement would be above it
    btn.getBoundingClientRect = () => ({ top: 200, bottom: 232, left: 100, right: 132, width: 32, height: 32, x: 100, y: 200, toJSON: () => ({}) });
    btn.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(1000);
    const tip = document.querySelector<HTMLElement>(".wks-tip")!;
    expect(tip.textContent).toBe("History");
    expect(parseInt(tip.style.top, 10), "below the button's bottom edge").toBeGreaterThanOrEqual(232);
    vi.useRealTimers();
  });
});
