// AdminModerationTab: after a failed load the form is blank, so saving would overwrite the stored
// settings. Both sections (abuse filter and guest limits) disable their fields, show LoadFailed, and
// refuse to save even if the disabled attribute is removed.
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

let refetch: ReturnType<typeof vi.fn>;
let mutateAsync: ReturnType<typeof vi.fn>;
let limitsMutateAsync: ReturnType<typeof vi.fn>;
vi.mock("../data/queries", () => ({
  useAbuseFilterConfig: () => ({ data: undefined, isLoading: false, isError: true, refetch: (...a: unknown[]) => refetch(...a) }),
  useUpdateAbuseFilterConfig: () => ({ isPending: false, mutateAsync: (...a: unknown[]) => mutateAsync(...a) }),
  useGuestLimits: () => ({ data: undefined, isLoading: false, isError: true, refetch: (...a: unknown[]) => refetch(...a) }),
  useUpdateGuestLimits: () => ({ isPending: false, mutateAsync: (...a: unknown[]) => limitsMutateAsync(...a) }),
}));

const { AdminModerationTab } = await import("./AdminModerationTab");

let host: HTMLDivElement;
let root: Root;
function draw(component: () => ReturnType<typeof createElement> = AdminModerationTab as never) {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(component))); });
  return host;
}
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

// React ignores a plain `.value =` on a controlled field, so use the native setter and fire `input`.
function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.removeAttribute("disabled");
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  act(() => { el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function click(el: Element) {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
}

describe("AdminModerationTab after a failed load", () => {
  it("disables the form, shows LoadFailed, and a retry that refetches", async () => {
    refetch = vi.fn();
    mutateAsync = vi.fn();
    limitsMutateAsync = vi.fn();
    const el = draw();

    expect(el.querySelector('[data-testid="admin-moderation-failed"]'), "LoadFailed rendered").toBeTruthy();
    expect((el.querySelector('[data-testid="abuse-shrink-percent"]') as HTMLInputElement).disabled).toBe(true);
    expect((el.querySelector('[data-testid="abuse-banned-words"]') as HTMLTextAreaElement).disabled).toBe(true);
    expect(el.querySelector('[data-testid="admin-guest-limits-failed"]'), "guest-limits LoadFailed rendered").toBeTruthy();
    const limitFields = Array.from(el.querySelectorAll<HTMLInputElement>('[data-testid^="guest-limit-"]'));
    expect(limitFields.length).toBe(11);
    for (const f of limitFields) expect(f.disabled).toBe(true);
    expect(el.querySelector('[data-testid="abuse-save"]'), "no save bar before editing").toBeNull();

    const retry = el.querySelector('[data-testid="admin-moderation-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    await click(retry);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("refuses to save even with the disabled attribute removed", async () => {
    refetch = vi.fn();
    mutateAsync = vi.fn();
    limitsMutateAsync = vi.fn();
    const el = draw();
    typeInto(el.querySelector('[data-testid="abuse-banned-words"]') as HTMLTextAreaElement, "spam");
    const save = el.querySelector('[data-testid="abuse-save"]') as HTMLButtonElement;
    expect(save, "save bar shown after editing").toBeTruthy();
    await click(save);
    expect(mutateAsync, "abuse filter save fired").not.toHaveBeenCalled();

    typeInto(el.querySelector('[data-testid="guest-limit-publishPerLink"]') as HTMLInputElement, "10");
    const saveLimits = el.querySelector('[data-testid="guest-limits-save"]') as HTMLButtonElement;
    expect(saveLimits).toBeTruthy();
    await click(saveLimits);
    expect(limitsMutateAsync, "guest-limits save fired").not.toHaveBeenCalled();
  });
});
