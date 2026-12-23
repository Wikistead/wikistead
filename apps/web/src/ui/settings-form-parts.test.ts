// @vitest-environment happy-dom
// SettingsSection, SettingsField, SettingsSaveBar and useDirtyForm, rendered with real events and a
// MemoryRouter.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Routes, Route, Link, useNavigate, useLocation } from "react-router-dom";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SettingsField, SETTINGS_FIELD_MAX_WIDTH } = await import("./SettingsField");
const { SettingsSection } = await import("./SettingsSection");
const { SettingsSaveBar, useDirtyForm } = await import("./SettingsSaveBar");

const h = createElement;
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
const q = <E extends Element = HTMLElement>(sel: string) => document.body.querySelector<E & HTMLElement>(sel);

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("SettingsField", () => {
  it("ties the label to the control and puts the hint below it in aria-describedby", () => {
    render(h(SettingsField, { label: "Name", hint: "Shown to members", children: h("input", { "data-testid": "c" }) }));
    const input = q<HTMLInputElement>('[data-testid="c"]')!;
    const label = q<HTMLLabelElement>("label")!;
    expect(input.id).not.toBe("");
    expect(label.htmlFor).toBe(input.id);
    expect(label.className).toContain("text-sm");
    const hint = document.getElementById(input.getAttribute("aria-describedby")!)!;
    expect(hint.textContent).toBe("Shown to members");
    expect(hint.className).toContain("text-xs");
    // below the control (above it would be wrong)
    expect(input.compareDocumentPosition(hint) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(input.hasAttribute("aria-invalid")).toBe(false);
  });

  it("announces an error and marks the control invalid, keeping an existing aria-describedby", () => {
    render(h(SettingsField, {
      label: "Name", hint: "hint", error: "Required",
      children: h("input", { "data-testid": "c", "aria-describedby": "outside" }),
    }));
    const input = q<HTMLInputElement>('[data-testid="c"]')!;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const ids = input.getAttribute("aria-describedby")!.split(" ");
    expect(ids[0]).toBe("outside");
    const alert = q('[role="alert"]')!;
    expect(alert.textContent).toBe("Required");
    expect(ids).toContain(alert.id);
    expect(ids).toHaveLength(3);
  });

  it("two instances never share an id", () => {
    render(h("div", null,
      h(SettingsField, { label: "A", children: h("input", { "data-testid": "a" }) }),
      h(SettingsField, { label: "B", children: h("input", { "data-testid": "b" }) })));
    expect(q('[data-testid="a"]')!.id).not.toBe(q('[data-testid="b"]')!.id);
  });

  it("caps inputs at 480px, but not textareas or fullWidth controls", () => {
    render(h("div", null,
      h(SettingsField, { label: "A", children: h("input", { "data-testid": "a" }) }),
      h(SettingsField, { label: "B", children: h("textarea", { "data-testid": "b" }) }),
      h(SettingsField, { label: "C", fullWidth: true, children: h("input", { "data-testid": "c" }) })));
    expect(q('[data-testid="a"]')!.parentElement!.className).toContain(SETTINGS_FIELD_MAX_WIDTH);
    expect(q('[data-testid="b"]')!.parentElement!.className ?? "").not.toContain(SETTINGS_FIELD_MAX_WIDTH);
    expect(q('[data-testid="c"]')!.parentElement!.className ?? "").not.toContain(SETTINGS_FIELD_MAX_WIDTH);
  });

  it("hands the same wiring to a render-function control", () => {
    render(h(SettingsField, {
      label: "Name", error: "Bad",
      children: (p) => h("span", null, h("input", { "data-testid": "inner", ...p })),
    }));
    const input = q<HTMLInputElement>('[data-testid="inner"]')!;
    expect(q<HTMLLabelElement>("label")!.htmlFor).toBe(input.id);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(q('[role="alert"]')!.id);
  });
});

describe("SettingsSection", () => {
  it("is a section named by its h3, with the action beside the heading", () => {
    render(h(SettingsSection, {
      heading: "Members", description: "Who can sign in",
      action: h("button", { "data-testid": "invite" }, "Invite"),
      children: h("p", null, "body"),
    }));
    const section = q("section")!;
    const heading = document.getElementById(section.getAttribute("aria-labelledby")!)!;
    expect(heading.tagName).toBe("H3");
    expect(heading.textContent).toBe("Members");
    expect(q("header")!.contains(q('[data-testid="invite"]'))).toBe(true);
  });

  it("draws the separator only on a section that follows another section", () => {
    render(h("div", null,
      h(SettingsSection, { heading: "One" }),
      h(SettingsSection, { heading: "Two" })));
    const [a, b] = Array.from(document.querySelectorAll("section"));
    // Both sections carry the sibling-selector class, and CSS decides which draws the rule.
    for (const s of [a, b]) {
      expect(s.hasAttribute("data-settings-section")).toBe(true);
      expect(s.className).toContain("[[data-settings-section]+&]:border-t");
      expect(s.className).toContain("[[data-settings-section]+&]:mt-8");
      expect(s.className).toContain("[[data-settings-section]+&]:pt-6");
      expect(s.className).not.toMatch(/(^|\s)border-t(\s|$)/);
    }
  });
});

// ---- save bar ---------------------------------------------------------------------------------

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void };
function deferred(): Deferred {
  let resolve!: () => void, reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function NameForm({ onSave, initial = { name: "Acme" } }: { onSave: (v: { name: string }) => unknown; initial?: { name: string } }) {
  const form = useDirtyForm({ initial, onSave });
  const navigate = useNavigate();
  return h(SettingsSection, { heading: "General" },
    // save, then navigate in the same tick
    h("button", { "data-testid": "save-and-go", onClick: async () => { if (await form.save()) navigate("/other"); } }, "go"),
    h(SettingsField, { label: "Name", children: h("input", {
      "data-testid": "name", value: form.values.name,
      onChange: (e: { target: HTMLInputElement }) => form.setField("name", e.target.value),
    }) }),
    h(SettingsSaveBar, { form }));
}

function Where() {
  const loc = useLocation();
  return h("output", { "data-testid": "where" }, loc.pathname + loc.search);
}
function Nav() {
  const navigate = useNavigate();
  return h("div", null,
    h(Link, { to: "/other", "data-testid": "link-away" } as Parameters<typeof Link>[0], "away"),
    h("button", { "data-testid": "nav-away", onClick: () => navigate("/other") }, "nav"),
    h("button", { "data-testid": "nav-back", onClick: () => navigate(-1) }, "back"),
    h("button", { "data-testid": "nav-query", onClick: () => navigate("/settings?tab=x") }, "query"));
}
function App({ onSave }: { onSave: (v: { name: string }) => unknown }) {
  return h(MemoryRouter, { initialEntries: ["/start", "/settings"], initialIndex: 1 },
    h(Where), h(Nav),
    h(Routes, null,
      h(Route, { path: "/settings", element: h(NameForm, { onSave }) }),
      h(Route, { path: "*", element: h("p", { "data-testid": "elsewhere" }, "elsewhere") })));
}

const bar = () => q('[data-testid="settings-save-bar"]');
const saveBtn = () => q<HTMLButtonElement>('[data-testid="settings-save-bar-save"]');
const nameInput = () => q<HTMLInputElement>('[data-testid="name"]')!;
const where = () => q('[data-testid="where"]')!.textContent;
const click = (el: HTMLElement | null) => act(() => { el!.click(); });

describe("SettingsSaveBar / useDirtyForm", () => {
  it("appears only once the form differs from what was loaded, and disappears when edited back", () => {
    render(h(App, { onSave: vi.fn() }));
    expect(bar()).toBeNull();
    typeInto(nameInput(), "Acme Inc");
    expect(bar()).not.toBeNull();
    expect(bar()!.textContent).toContain("common.save");
    expect(bar()!.textContent).toContain("common.cancel");
    typeInto(nameInput(), "Acme");
    expect(bar()).toBeNull();
  });

  it("Cancel reverts to the loaded value", () => {
    render(h(App, { onSave: vi.fn() }));
    typeInto(nameInput(), "Changed");
    click(q('[data-testid="settings-save-bar-cancel"]'));
    expect(nameInput().value).toBe("Acme");
    expect(bar()).toBeNull();
  });

  it("Save sends the edits, disables while pending, then rebaselines on the saved values", async () => {
    const d = deferred();
    const onSave = vi.fn(() => d.promise);
    render(h(App, { onSave }));
    typeInto(nameInput(), "New name");
    click(saveBtn());
    expect(onSave).toHaveBeenCalledWith({ name: "New name" });
    expect(saveBtn()!.disabled).toBe(true);
    expect(saveBtn()!.getAttribute("aria-busy")).toBe("true");
    click(saveBtn());
    expect(onSave).toHaveBeenCalledTimes(1);
    await act(async () => { d.resolve(); await d.promise; });
    expect(bar()).toBeNull();
    expect(nameInput().value).toBe("New name");
  });

  it("a failed save keeps the edits and the bar", async () => {
    const d = deferred();
    render(h(App, { onSave: () => d.promise }));
    typeInto(nameInput(), "New name");
    click(saveBtn());
    await act(async () => { d.reject(new Error("boom")); await d.promise.catch(() => {}); });
    expect(bar()).not.toBeNull();
    expect(saveBtn()!.disabled).toBe(false);
    expect(nameInput().value).toBe("New name");
  });

  it("shows a failed save in the bar as an alert, and clears it on the next edit", async () => {
    const d = deferred();
    render(h(App, { onSave: () => d.promise }));
    typeInto(nameInput(), "New name");
    expect(q('[data-testid="settings-save-bar-error"]')).toBeNull();
    click(saveBtn());
    await act(async () => { d.reject(new Error("boom")); await d.promise.catch(() => {}); });
    const alert = q('[data-testid="settings-save-bar-error"]')!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe("settingsForm.saveFailed");
    typeInto(nameInput(), "New name 2");
    expect(q('[data-testid="settings-save-bar-error"]')).toBeNull();
  });

  it("follows a refetch while clean and keeps edits while dirty", () => {
    function Host() {
      const [initial, setInitial] = useState({ name: "Acme" });
      return h(MemoryRouter, null,
        h("button", { "data-testid": "refetch", onClick: () => setInitial({ name: "Server " + Math.random() }) }),
        h(NameForm, { onSave: vi.fn(), initial }));
    }
    render(h(Host));
    click(q('[data-testid="refetch"]'));
    expect(nameInput().value).toMatch(/^Server /);
    expect(bar()).toBeNull();
    typeInto(nameInput(), "Mine");
    click(q('[data-testid="refetch"]'));
    expect(nameInput().value).toBe("Mine");
    expect(bar()).not.toBeNull();
  });
});

describe("leaving with unsaved changes", () => {
  const dialog = () => q('[data-testid="confirm-dialog"]');
  const stayBtn = () => Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === "common.cancel")!;
  const leaveBtn = () => q('[data-testid="settings-save-bar-leave-confirm"]');

  it("navigates freely while clean", () => {
    render(h(App, { onSave: vi.fn() }));
    click(q('[data-testid="link-away"]'));
    expect(where()).toBe("/other");
    expect(dialog()).toBeNull();
  });

  it.each(["link-away", "nav-away", "nav-back"])("holds %s behind a confirm while dirty and keeps the edits on Stay", (id) => {
    render(h(App, { onSave: vi.fn() }));
    typeInto(nameInput(), "Unsaved");
    click(q(`[data-testid="${id}"]`));
    expect(where()).toBe("/settings");
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("settingsForm.leaveMessage");
    click(stayBtn());
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings");
    expect(nameInput().value).toBe("Unsaved");
  });

  it.each([["link-away", "/other"], ["nav-back", "/start"]])("performs %s once the user confirms", (id, dest) => {
    render(h(App, { onSave: vi.fn() }));
    typeInto(nameInput(), "Unsaved");
    click(q(`[data-testid="${id}"]`));
    click(leaveBtn());
    expect(where()).toBe(dest);
    expect(q('[data-testid="elsewhere"]')).not.toBeNull();
  });

  it("lets a same-screen query change through without asking", () => {
    render(h(App, { onSave: vi.fn() }));
    typeInto(nameInput(), "Unsaved");
    click(q('[data-testid="nav-query"]'));
    expect(where()).toBe("/settings?tab=x");
    expect(dialog()).toBeNull();
    expect(nameInput().value).toBe("Unsaved");
  });

  it("stops guarding once the edits are saved", async () => {
    render(h(App, { onSave: () => Promise.resolve() }));
    typeInto(nameInput(), "Saved");
    await act(async () => { saveBtn()!.click(); });
    click(q('[data-testid="nav-away"]'));
    expect(where()).toBe("/other");
    expect(dialog()).toBeNull();
  });

  it("lets `if (await form.save()) navigate(...)` through in the same tick", async () => {
    render(h(App, { onSave: () => Promise.resolve() }));
    typeInto(nameInput(), "Saved");
    await act(async () => { q('[data-testid="save-and-go"]')!.click(); });
    expect(dialog()).toBeNull();
    expect(where()).toBe("/other");
  });

  it("performs a held navigation once the edits are reverted instead of dropping it", () => {
    render(h(App, { onSave: vi.fn() }));
    typeInto(nameInput(), "Unsaved");
    click(q('[data-testid="nav-away"]'));
    expect(where()).toBe("/settings");
    click(q('[data-testid="settings-save-bar-cancel"]'));
    expect(where()).toBe("/other");
  });

  it("asks the browser to confirm a tab close only while dirty", () => {
    const fire = () => {
      const ev = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    render(h(App, { onSave: vi.fn() }));
    expect(fire()).toBe(false);
    typeInto(nameInput(), "Unsaved");
    expect(fire()).toBe(true);
    click(q('[data-testid="settings-save-bar-cancel"]'));
    expect(fire()).toBe(false);
  });
});
