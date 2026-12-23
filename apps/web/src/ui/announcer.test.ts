// @vitest-environment happy-dom
//
// Announcements without their own element go through one polite live region. Toasts are announced only
// by Sonner's own region.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { LiveAnnouncer, announce } = await import("./announcer");
const { SettingsSaveBar, useDirtyForm } = await import("./SettingsSaveBar");
const { Toasts, notify } = await import("./toast");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});
const render = (node: ReactNode) => act(() => root.render(node));
const region = () => document.body.querySelector<HTMLElement>('[data-testid="live-announcer"]')!;

describe("LiveAnnouncer", () => {
  it("is one polite, atomic status region present before anything is said", () => {
    render(createElement(LiveAnnouncer));
    expect(document.body.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).toHaveLength(1);
    expect(region().textContent).toBe("");
  });

  it("speaks a message, and speaks the same message again as a new node", () => {
    render(createElement(LiveAnnouncer));
    act(() => announce("Saved"));
    const first = region().firstElementChild;
    expect(region().textContent).toBe("Saved");
    act(() => announce("Saved"));
    expect(region().textContent).toBe("Saved");
    expect(region().firstElementChild, "an identical repeat must still mutate the region").not.toBe(first);
  });
});

function Form({ onSave }: { onSave: () => Promise<unknown> }) {
  const form = useDirtyForm({ initial: { name: "a" }, onSave });
  return createElement("div", null,
    createElement("input", { "data-testid": "name", value: form.values.name, onChange: (e: { target: { value: string } }) => form.setField("name", e.target.value) }),
    createElement(SettingsSaveBar, { form }),
  );
}
const typeInto = (v: string) => act(() => {
  const input = document.body.querySelector<HTMLInputElement>('[data-testid="name"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const save = async () => { await act(async () => { document.body.querySelector<HTMLElement>('[data-testid="settings-save-bar-save"]')!.click(); }); };

describe("a settings save", () => {
  const mount = (onSave: () => Promise<unknown>) => render(createElement(MemoryRouter, null, createElement(LiveAnnouncer), createElement(Form, { onSave })));

  it("is announced when it succeeds", async () => {
    mount(() => Promise.resolve());
    act(() => announce(""));
    typeInto("b");
    expect(region().textContent).toBe("");
    await save();
    expect(region().textContent).toBe("toast.saved");
  });

  it("is not announced as saved when it fails", async () => {
    mount(() => Promise.reject(new Error("no")));
    act(() => announce(""));
    typeInto("b");
    await save();
    expect(region().textContent).toBe("");
    expect(document.body.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("toasts", () => {
  it("live inside Sonner's polite region, so notify() does not announce them again", async () => {

    render(createElement(MemoryRouter, null, createElement(LiveAnnouncer), createElement(Toasts)));
    await act(async () => { notify.error("Could not save"); await new Promise((r) => setTimeout(r, 100)); });
    const toastRegion = document.body.querySelector<HTMLElement>('section[aria-live="polite"]');
    expect(toastRegion, "Sonner's container is a polite live region").not.toBeNull();
    expect(toastRegion!.textContent).toContain("Could not save");
    expect(region().textContent, "the shared announcer stays silent for a toast").toBe("");
  });
});
