// @vitest-environment happy-dom
// The table-of-contents toggle is an icon button in the page header next to comments and history,
// and "Share" is an outline button. Public pages have no header, so their toggle stays in the title band.
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../notifications/useNotifications", () => ({
  useWatchState: () => ({ data: undefined, isPending: false }),
  useToggleWatch: () => ({ mutate: () => {}, isPending: false }),
}));

const { PageHeaderActions, PageStatus } = await import("./PageControls");

const noop = () => {};

function render(el: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { createRoot(host).render(el); });
  return host;
}
const header = (props: Record<string, unknown>) =>
  render(createElement(PageHeaderActions, { canEdit: true, editing: false, onEdit: noop, onDone: noop, ...props } as Parameters<typeof PageHeaderActions>[0]));

describe("the TOC toggle lives in the page header", () => {
  it.each([false, true])("is an icon button in the header's group (folded=%s), toggling and reporting its state", (folded) => {
    const onToggleToc = vi.fn();
    const host = header({ folded, tocOpen: true, onToggleToc, onHistory: noop, onToggleComments: noop });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="page-header-actions"] [data-testid="toc-toggle"]');
    expect(btn, "inside the header group").not.toBeNull();
    expect(btn!.getAttribute("aria-pressed")).toBe("true");
    expect(btn!.getAttribute("aria-label")).toBe("toc.toggle");
    expect(btn!.className, "not the floating round toolbar look").not.toContain("rounded-full");
    act(() => { btn!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onToggleToc).toHaveBeenCalledOnce();
  });

  it("sits right after history, in the icon group", () => {
    const host = header({ tocOpen: false, onToggleToc: noop, onHistory: noop, onToggleComments: noop, onShare: noop });
    const ids = Array.from(host.querySelectorAll('[data-testid="page-header-actions"] > button')).map((b) => b.getAttribute("data-testid"));
    expect(ids.slice(0, 4)).toEqual(["comments-toggle", "history-toggle", "toc-toggle", "share-page"]);
  });

  it("the band status renders a toggle only with onToggleToc", () => {
    const member = render(createElement(PageStatus, { canEdit: true, editing: false, onEdit: noop, onDone: noop, publishState: "draft" }));
    expect(member.querySelector('[data-testid="toc-toggle"]')).toBeNull();
    expect(member.querySelector('[data-testid="draft-badge"]')).not.toBeNull();
    const pub = render(createElement(PageStatus, { canEdit: false, editing: false, onEdit: noop, onDone: noop, tocOpen: false, onToggleToc: noop }));
    expect(pub.querySelector('[data-testid="toc-toggle"]')).not.toBeNull();
  });
});

describe("Share is an outline button", () => {
  it("has a border", () => {
    const host = header({ onShare: noop });
    const btn = host.querySelector<HTMLButtonElement>('[data-testid="share-page"]')!;
    expect(btn.className).toContain("border-border");
    expect(btn.textContent).toBe("page.share");
  });
});
