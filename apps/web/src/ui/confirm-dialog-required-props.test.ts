// @vitest-environment happy-dom
// ConfirmDialog requires `title` and `confirmLabel`. The `@ts-expect-error` lines below fail the
// typecheck if either becomes optional. The runtime tests check that the passed text is shown.
import { describe, it, expect, afterEach } from "vitest";
import { createElement, act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConfirmDialog } from "./dialogs";

type Props = ComponentProps<typeof ConfirmDialog>;
const noop = () => {};

// @ts-expect-error `title` is required
export const missingTitle: Props = { open: true, message: "m", confirmLabel: "Revoke", onClose: noop, onConfirm: noop };
// @ts-expect-error `confirmLabel` is required
export const missingLabel: Props = { open: true, message: "m", title: "Revoke this link?", onClose: noop, onConfirm: noop };
export const complete: Props = { open: true, message: "m", title: "Revoke this link?", confirmLabel: "Revoke", onClose: noop, onConfirm: noop };

let root: Root | undefined;
afterEach(() => { act(() => { root?.unmount(); }); root = undefined; document.body.innerHTML = ""; });

function render(props: Props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(ConfirmDialog, props)); });
}

describe("ConfirmDialog renders the caller's title and action verb", () => {
  it("shows the given title and confirm label, nothing generic", () => {
    render({ ...complete, confirmTestId: "x-confirm" });
    const dialog = document.querySelector('[data-testid="confirm-dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('[data-slot="dialog-title"]')!.textContent).toBe("Revoke this link?");
    expect(document.querySelector('[data-testid="x-confirm"]')!.textContent).toBe("Revoke");
  });

  it("follows `tone` for destructive styling and uses primary for a non-destructive action", () => {
    render({ ...complete, tone: "primary", confirmTestId: "p" });
    const primary = document.querySelector('[data-testid="p"]')!.className;
    act(() => { root?.unmount(); });
    document.body.innerHTML = "";
    render({ ...complete, confirmTestId: "d" });
    const danger = document.querySelector('[data-testid="d"]')!.className;
    expect(primary).not.toBe(danger);
  });

  it("uses the sm step (400px) of the dialog width scale", () => {
    render(complete);
    const content = document.querySelector('[data-testid="confirm-dialog"]')!;
    expect(content.getAttribute("data-size")).toBe("sm");
    expect(content.className).toContain("sm:max-w-[400px]");
    expect(content.className).not.toContain("sm:max-w-lg");
  });
});
