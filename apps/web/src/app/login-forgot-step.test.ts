// @vitest-environment happy-dom
//
// "Forgot your password?" opens a step to confirm the address before sending. The confirmation is the
// same whatever the server says, except for a server fault.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: (k: string, v?: Record<string, string>) => (v?.email ? `${k}(${v.email})` : k), i18n: { language: "en" } }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));

const { LocalLoginForm } = await import("./LocalLoginForm");

let host: HTMLDivElement;
let root: Root;
const onStage = vi.fn();
async function render(props: { mailOff?: boolean } = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(createElement(LocalLoginForm, { returnTo: "/", onStage, ...props })); });
  return host;
}
const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
const q = <T extends Element>(sel: string) => host.querySelector<T>(`[data-testid="${sel}"]`);

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  onStage.mockReset();
});

async function openStepWith(address: string) {
  await render();
  await act(async () => { typeInto(q<HTMLInputElement>("login-local-identifier")!, address); });
  await act(async () => { q<HTMLButtonElement>("login-local-forgot")!.click(); });
}

describe("the reset request is a step that confirms the address first", () => {
  it("opens the step with the typed address without sending", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await openStepWith("ana@example.test");
    expect(fetchSpy, "a click next to the password field mails nobody").not.toHaveBeenCalled();
    expect(q("login-forgot")).not.toBeNull();
    expect(q<HTMLInputElement>("login-forgot-identifier")!.value).toBe("ana@example.test");
    expect(q("login-local"), "the credential form steps aside").toBeNull();
    expect(onStage).toHaveBeenLastCalledWith("forgot");
  });

  it("cannot send an empty address", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await openStepWith("");
    expect(q<HTMLButtonElement>("login-forgot-submit")!.disabled).toBe(true);
  });

  it.each([202, 204, 400, 404, 429])("shows the confirmation for a %s answer", async (status) => {
    const fetchSpy = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal("fetch", fetchSpy);
    await openStepWith("who@example.test");
    await act(async () => { q<HTMLFormElement>("login-forgot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/auth/local/reset-request");
    expect(JSON.parse(String(init.body))).toEqual({ identifier: "who@example.test" });
    expect(q("login-local-reset-sent")!.textContent).toBe("auth.resetSent(who@example.test)");
    expect(q("login-forgot-error")).toBeNull();
  });

  it("reports a server fault instead of the confirmation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    await openStepWith("who@example.test");
    await act(async () => { q<HTMLFormElement>("login-forgot")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(q("login-local-reset-sent")).toBeNull();
    expect(q("login-forgot-error")!.textContent).toContain("auth.temporarilyUnavailable");
  });

  it("returns to the sign-in form on back", async () => {
    vi.stubGlobal("fetch", vi.fn());
    await openStepWith("x@example.test");
    await act(async () => { q<HTMLButtonElement>("login-forgot-back")!.click(); });
    expect(q("login-local")).not.toBeNull();
    expect(onStage).toHaveBeenLastCalledWith(null);
  });
});

describe("on a server that sends no mail", () => {
  it("says so before anything is typed, offers no form and sends nothing", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await render({ mailOff: true });
    await act(async () => { q<HTMLButtonElement>("login-local-forgot")!.click(); });
    expect(q("login-local-reset-no-mail")!.textContent).toBe("auth.resetNoMail");
    expect(q("login-forgot-submit")).toBeNull();
    expect(q("login-local-reset-sent")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
