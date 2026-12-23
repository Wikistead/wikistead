// @vitest-environment happy-dom
// The webhooks tab's layout, and the confirmation before leaving with a typed URL that was never added
// (the browser prompt on tab close, ConfirmDialog on in-app navigation).
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Routes, Route, Link } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
type MutateOpts = { onSuccess?: (v: unknown) => void; onError?: (e: unknown) => void };
const create = vi.fn((_body: unknown, opts?: MutateOpts) => { opts?.onSuccess?.({ id: "w1", url: "https://x.test/h", secret: "whsec_1" }); });
vi.mock("../data/queries", () => ({
  useEntitlements: () => ({ data: { branding: true, apiAccess: true, webhooks: true, maxSeats: null, requiredPlans: {} } }),
  useAiCapability: () => ({ data: undefined }),
  useAdminSurfaces: () => ({ data: ["billing"] }),
  useWebhooks: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
  useCreateWebhook: () => ({ mutate: create, isPending: false }),
  useDeleteWebhook: () => ({ mutate: vi.fn(), isPending: false }),
  useSetWebhookActive: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { AdminWebhooksTab } = await import("./AdminWebhooksTab");

afterEach(() => { document.body.innerHTML = ""; create.mockClear(); });

function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(MemoryRouter, { initialEntries: ["/admin/webhooks"] },
      createElement(Link, { to: "/elsewhere", "data-testid": "away" } as Parameters<typeof Link>[0], "away"),
      createElement(Routes, null,
        createElement(Route, { path: "/admin/webhooks", element: createElement(AdminWebhooksTab) }),
        createElement(Route, { path: "*", element: createElement("p", { "data-testid": "elsewhere" }, "elsewhere") }))));
  });
  return () => { act(() => root.unmount()); host.remove(); };
}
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
const dialog = () => q("confirm-dialog");

describe("lays out AdminWebhooksTab", () => {
  it("renders the add section, then the list, with the URL label tied to its field", () => {
    const unmount = render();
    const headings = Array.from(document.querySelectorAll("section[aria-labelledby]"))
      .map((s) => document.getElementById(s.getAttribute("aria-labelledby")!)!.textContent);
    expect(headings).toEqual(["adminWebhooks.createTitle", "adminWebhooks.listTitle"]);
    const url = q<HTMLInputElement>("webhook-url")!;
    expect(document.querySelector<HTMLLabelElement>(`label[for="${url.id}"]`)?.textContent).toBe("adminWebhooks.url");
    unmount();
  });
});

describe("guards leaving AdminWebhooksTab with a typed, un-added URL", () => {
  it("navigates freely while the field is empty", () => {
    const unmount = render();
    expect(fireBeforeUnload()).toBe(false);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    expect(dialog()).toBeNull();
    unmount();
  });

  it("does not hold navigation for whitespace only", () => {
    const unmount = render();
    type(q<HTMLInputElement>("webhook-url")!, "   ");
    expect(fireBeforeUnload()).toBe(false);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    unmount();
  });

  it("holds navigation behind a confirm while a URL is typed, and staying keeps it", () => {
    const unmount = render();
    type(q<HTMLInputElement>("webhook-url")!, "https://hooks.example.test/in");
    expect(fireBeforeUnload(), "closing the tab asks the browser to confirm").toBe(true);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere"), "the navigation is held").toBeNull();
    expect(dialog()?.textContent).toContain("settingsForm.leaveMessage");
    const stay = Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === "common.cancel")!;
    act(() => { stay.click(); });
    expect(dialog()).toBeNull();
    expect(q<HTMLInputElement>("webhook-url")!.value).toBe("https://hooks.example.test/in");
    unmount();
  });

  it("confirming the discard performs the held navigation", () => {
    const unmount = render();
    type(q<HTMLInputElement>("webhook-url")!, "https://hooks.example.test/in");
    act(() => { q("away")!.click(); });
    act(() => { q("webhook-leave-confirm")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    unmount();
  });

  it("once the endpoint is added the field is empty again and nothing is held", () => {
    const unmount = render();
    type(q<HTMLInputElement>("webhook-url")!, "https://hooks.example.test/in");
    act(() => { q("webhook-create")!.click(); });
    expect(create).toHaveBeenCalledWith({ url: "https://hooks.example.test/in" }, expect.anything());
    expect(q("webhook-secret"), "the one-time secret is shown").not.toBeNull();
    expect(fireBeforeUnload()).toBe(false);
    act(() => { q("away")!.click(); });
    expect(q("elsewhere")).not.toBeNull();
    unmount();
  });
});
