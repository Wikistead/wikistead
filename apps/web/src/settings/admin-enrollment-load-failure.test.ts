// AdminEnrollmentSection: after a failed load the form holds defaults (`invite_only`, no groups), so
// saving would overwrite the real policy. Save is disabled, LoadFailed is shown, and the handler refuses.
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));
// UI components are rendered for real so the `disabled` wiring is exercised.

let refetch: ReturnType<typeof vi.fn>;
let mutate: ReturnType<typeof vi.fn>;
vi.mock("../data/queries", () => ({
  useEnrollment: () => ({ data: undefined, isLoading: false, isError: true, refetch: (...a: unknown[]) => refetch(...a) }),
  useSetEnrollPolicy: () => ({ isPending: false, mutate: (...a: unknown[]) => mutate(...a) }),
  useAddEnrollDomain: () => ({ isPending: false, mutate: vi.fn() }),
  useVerifyEnrollDomain: () => ({ isPending: false, mutate: vi.fn() }),
  useRemoveEnrollDomain: () => ({ mutate: vi.fn() }),
  // Only used for the `open` warning text.
  useAdminConnections: () => ({ data: [], isError: false, isPending: false }),
  useLoginMethods: () => ({ data: undefined, isError: false, isPending: false }),
}));

const { AdminEnrollmentSection } = await import("./AdminEnrollmentSection");

let host: HTMLDivElement;
let root: Root;
function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(AdminEnrollmentSection)); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function forceClick(button: HTMLButtonElement) {
  button.removeAttribute("disabled");
  act(() => { button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}

describe("AdminEnrollmentSection after a failed load", () => {
  it("disables Save, shows LoadFailed, and retries", () => {
    refetch = vi.fn();
    mutate = vi.fn();
    const el = draw();

    expect(el.querySelector('[data-testid="admin-enrollment-failed"]'), "LoadFailed rendered").toBeTruthy();
    expect((el.querySelector('[data-testid="enroll-save"]') as HTMLButtonElement).disabled).toBe(true);

    const retry = el.querySelector('[data-testid="admin-enrollment-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("refuses to save even with the disabled attribute removed", () => {
    refetch = vi.fn();
    mutate = vi.fn();
    const el = draw();
    const save = el.querySelector('[data-testid="enroll-save"]') as HTMLButtonElement;
    forceClick(save);
    expect(mutate, "save fired").not.toHaveBeenCalled();
  });
});
