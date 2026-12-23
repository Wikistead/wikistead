// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

type MutateOpts = { onSuccess?: () => void; onError?: (e: unknown) => void };
const update = vi.fn((_body: unknown, opts?: MutateOpts) => { opts?.onSuccess?.(); });
let readFailed = false;
vi.mock("../data/queries", () => ({
  useBranding: () => ({ data: readFailed ? undefined : { productName: "Wikistead", displayName: "Acme", accentKey: "blue", logoUrl: null }, isError: readFailed, refetch: vi.fn() }),
  useUpdateTenantBranding: () => ({ isPending: false, mutate: update }),
}));
const success = vi.fn();
vi.mock("../ui/toast", () => ({ notify: { success: (m: string) => success(m), error: vi.fn() } }));

const { WorkspaceNameSection } = await import("./WorkspaceNameSection");

let host: HTMLDivElement; let root: Root;
const mount = () => { host = document.createElement("div"); document.body.appendChild(host); act(() => { root = createRoot(host); root.render(createElement(MemoryRouter, null, createElement(WorkspaceNameSection))); }); };
beforeEach(() => { readFailed = false; });
afterEach(() => { act(() => root.unmount()); host.remove(); update.mockClear(); success.mockClear(); });
const q = <E extends HTMLElement = HTMLElement>(id: string) => document.body.querySelector<E>(`[data-testid="${id}"]`);
const type = (el: HTMLInputElement, value: string) => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
};

describe("the workspace name section", () => {
  it("shows Save only once the name differs (trailing spaces alone do not count)", () => {
    mount();
    expect(q<HTMLInputElement>("tenant-name-input")!.value).toBe("Acme");
    expect(q("tenant-name-save")).toBeNull();
    type(q<HTMLInputElement>("tenant-name-input")!, "Acme  ");
    expect(q("tenant-name-save")).toBeNull();
    type(q<HTMLInputElement>("tenant-name-input")!, "Acme Wiki");
    expect(q("tenant-name-save")).not.toBeNull();
  });
  it("saves the trimmed name with the stored accent, and a cleared name as null", async () => {
    mount();
    type(q<HTMLInputElement>("tenant-name-input")!, "  Acme Wiki ");
    await act(async () => { q("tenant-name-save")!.click(); });
    expect(update).toHaveBeenLastCalledWith({ accentKey: "blue", displayName: "Acme Wiki" }, expect.anything());
    expect(success).toHaveBeenCalledWith("toast.saved");
    type(q<HTMLInputElement>("tenant-name-input")!, "");
    await act(async () => { q("tenant-name-save")!.click(); });
    expect(update).toHaveBeenLastCalledWith({ accentKey: "blue", displayName: null }, expect.anything());
  });
  it("a failed read shows the retry, not an empty field that could blank the name", () => {
    readFailed = true;
    mount();
    expect(q("workspace-name-failed")).not.toBeNull();
    expect(q("tenant-name-input")).toBeNull();
  });
});
