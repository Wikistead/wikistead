// @vitest-environment happy-dom
// AI tab connection form save bar. The API key is write-only, so a typed key counts as unsaved and the
// field is cleared after saving. The consent switch saves on change.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

type MutateOpts = { onSuccess?: () => void; onError?: (e: unknown) => void };
const update = vi.fn((_body: unknown, opts?: MutateOpts) => { opts?.onSuccess?.(); });
// Invokes callbacks like the real mutation.
const toggle = vi.fn((_v: unknown, opts?: MutateOpts) => { opts?.onSuccess?.(); });
vi.mock("../data/queries", () => ({
  useAiProviderConfig: () => ({ data: { provider: "anthropic", model: "claude-x" }, isSuccess: true }),
  useUpdateAiProviderConfig: () => ({ mutate: update, isPending: false }),
  useDeleteAiProviderConfig: () => ({ mutate: vi.fn(), isPending: false }),
  useAdminAiSettings: () => ({ data: { aiEnabled: false }, isLoading: false }),
  useUpdateAdminAiSettings: () => ({ mutate: toggle, isPending: false }),
  useAiCapability: () => ({ data: { available: false, entitled: true, configured: true, tenantEnabled: false } }),
  useEntitlements: () => ({ data: { selfHosted: false } }),
}));
const success = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { success: (m: string) => success(m), error: vi.fn() } }));

const { AdminAiTab } = await import("./AdminAiTab");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(AdminAiTab))); });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  update.mockClear(); toggle.mockClear(); success.mockClear();
});

const q = <E extends HTMLElement = HTMLElement>(id: string) => document.body.querySelector<E>(`[data-testid="${id}"]`);
const type = (el: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
};
const fireBeforeUnload = () => {
  const ev = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(ev);
  return ev.defaultPrevented;
};

describe("AdminAiTab connection form save bar", () => {
  it("offers nothing to save until something changed", () => {
    expect(q("ai-save")).toBeNull();
    expect(fireBeforeUnload()).toBe(false);
  });

  it("treats a typed key as unsaved and clears it after saving", async () => {
    type(q<HTMLInputElement>("ai-api-key")!, "sk-new");
    expect(q("ai-save"), "a key alone is something to save").not.toBeNull();
    expect(fireBeforeUnload(), "leave prompt armed").toBe(true);
    await act(async () => { q("ai-save")!.click(); });
    expect(update).toHaveBeenCalledWith({ provider: "anthropic", model: "claude-x", apiKey: "sk-new" }, expect.anything());
    expect(q<HTMLInputElement>("ai-api-key")!.value, "key field cleared after save").toBe("");
    expect(q("ai-save")).toBeNull();
    expect(fireBeforeUnload()).toBe(false);
  });

  it("Cancel drops a typed key along with the other edits", () => {
    type(q<HTMLInputElement>("ai-model")!, "claude-y");
    type(q<HTMLInputElement>("ai-api-key")!, "sk-new");
    act(() => { q("ai-cancel")!.click(); });
    expect(q<HTMLInputElement>("ai-model")!.value).toBe("claude-x");
    expect(q<HTMLInputElement>("ai-api-key")!.value).toBe("");
    expect(q("ai-save")).toBeNull();
  });

  it("refuses an empty model and keeps the edits", async () => {
    type(q<HTMLInputElement>("ai-model")!, "  ");
    await act(async () => { q("ai-save")!.click(); });
    expect(update).not.toHaveBeenCalled();
    expect(q("ai-form-error")?.textContent).toBe("adminAi.modelRequired");
    expect(q("ai-save")).not.toBeNull();
  });

  it("saves the consent switch immediately without a toast", () => {
    act(() => { q("ai-enabled-toggle")!.click(); });
    expect(toggle).toHaveBeenCalledWith(true, expect.anything());
    expect(q("ai-save"), "a switch is not a pending edit").toBeNull();
    expect(success).not.toHaveBeenCalled();
  });
});
