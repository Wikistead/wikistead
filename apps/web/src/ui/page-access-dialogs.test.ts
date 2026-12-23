// @vitest-environment happy-dom
// The restrictions (deny list) and freeze dialogs. A failed read is never shown as an empty deny
// list or as freeze "off", and a restriction only sends a chosen candidate.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "" }) }));
vi.mock("./toast", () => ({ notify: { success: () => {}, error: () => {} } }));

type Q<T> = { data: T | undefined; isLoading: boolean; isError: boolean; refetch: () => void };
const ok = <T,>(data: T): Q<T> => ({ data, isLoading: false, isError: false, refetch: () => {} });
const failed = <T,>(): Q<T> => ({ data: undefined, isLoading: false, isError: true, refetch: () => {} });
const S = {
  restrictions: ok<{ principal: string; displayName: string | null }[]>([]) as Q<{ principal: string; displayName: string | null }[]>,
  candidates: ok<{ sub: string; displayName: string | null }[]>([]),
  page: { data: { id: "p1", frozen: null as null | "guests" | "full" }, isError: false, refetch: () => {} } as { data: unknown; isError: boolean; refetch: () => void },
};
const calls: string[] = [];
const mutation = (name: string) => () => ({ isPending: false, mutate: (arg: unknown, o?: { onSuccess?: () => void }) => { calls.push(`${name}(${JSON.stringify(arg)})`); o?.onSuccess?.(); } });
vi.mock("../data/queries", () => ({
  usePageRestrictions: () => S.restrictions,
  useRestrict: mutation("restrict"),
  useUnrestrict: mutation("unrestrict"),
  usePageMemberCandidates: () => S.candidates,
  usePage: () => S.page,
  useSetFrozen: mutation("setFrozen"),
}));

const { PageRestrictionsDialog } = await import("./PageRestrictionsDialog");
const { PageFreezeDialog } = await import("./PageFreezeDialog");

let host: HTMLDivElement;
let root: Root;
const $ = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const render = (el: ReturnType<typeof createElement>) => act(() => { root = createRoot(host); root.render(el); });
const typeInto = (input: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  calls.length = 0;
  S.restrictions = ok([]);
  S.candidates = ok([]);
  S.page = { data: { id: "p1", frozen: null }, isError: false, refetch: () => {} };
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => { act(() => root?.unmount()); host.remove(); document.body.innerHTML = ""; });

describe("the restrictions dialog", () => {
  it("is closed without a page id", () => {
    render(createElement(PageRestrictionsDialog, { pageId: null, onClose: () => {} }));
    expect($("page-restrictions-dialog")).toBeNull();
  });

  it("lists the restricted, says when there are none, and removes one", () => {
    S.restrictions = ok([{ principal: "user:x", displayName: "Xavier" }]);
    render(createElement(PageRestrictionsDialog, { pageId: "p1", onClose: () => {} }));
    expect($("restrict-item")!.textContent).toContain("Xavier");
    act(() => { $("restrict-remove")!.click(); });
    expect(calls).toEqual([`unrestrict(${JSON.stringify({ principal: "user:x" })})`]);
    act(() => root.unmount());
    S.restrictions = ok([]);
    render(createElement(PageRestrictionsDialog, { pageId: "p1", onClose: () => {} }));
    expect($("restrict-empty")).not.toBeNull();
  });

  it("a failed read is a failure, never an empty deny list", () => {
    S.restrictions = failed();
    render(createElement(PageRestrictionsDialog, { pageId: "p1", onClose: () => {} }));
    expect($("restrict-failed")).not.toBeNull();
    expect($("restrict-empty")).toBeNull();
  });

  it("restricting sends the chosen candidate, never the typed text", () => {
    S.candidates = ok([{ sub: "carol", displayName: "Carol" }]);
    render(createElement(PageRestrictionsDialog, { pageId: "p1", onClose: () => {} }));
    typeInto($("restrict-sub") as HTMLInputElement, "car");
    act(() => { $("restrict-add")!.click(); });
    expect(calls).toEqual([]);
    act(() => { $("restrict-candidate")!.click(); });
    act(() => { $("restrict-add")!.click(); });
    expect(calls).toEqual([`restrict(${JSON.stringify({ principal: "user:carol" })})`]);
  });
});

describe("the freeze dialog", () => {
  it("sets the level", () => {
    render(createElement(PageFreezeDialog, { pageId: "p1", onClose: () => {} }));
    act(() => { $("freeze-guests")!.click(); });
    expect(calls).toEqual(['setFrozen("guests")']);
  });

  it("a failed page read leaves no choice enabled at a guessed 'off'", () => {
    S.page = { data: undefined, isError: true, refetch: () => {} };
    render(createElement(PageFreezeDialog, { pageId: "p1", onClose: () => {} }));
    expect(($("freeze-off") as HTMLButtonElement).disabled).toBe(true);
    expect($("freeze-failed")).not.toBeNull();
  });
});
