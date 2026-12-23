// @vitest-environment happy-dom
// The password sign-in form links both fields to the error band with `aria-describedby` (resolved by id
// in the live DOM) and sets `aria-invalid` only when the failure is about what was typed.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { LocalLoginForm } = await import("./LocalLoginForm");

let host: HTMLDivElement;
let root: Root;

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(createElement(LocalLoginForm, { returnTo: "/" })); });
  return host;
}

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The text `aria-describedby` resolves to, by id lookup in the document. */
function resolvedDescription(input: HTMLElement): Element | null {
  const id = input.getAttribute("aria-describedby");
  return id ? document.getElementById(id) : null;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("sign-in form error ARIA", () => {
  it("sets neither attribute before an error", async () => {
    const el = await render();
    const identifier = el.querySelector('[data-testid="login-local-identifier"]') as HTMLInputElement;
    const password = el.querySelector('[data-testid="login-local-password"]') as HTMLInputElement;
    expect(el.querySelector('[data-testid="login-local-error"]'), "no band before any submit").toBeNull();
    expect(identifier.getAttribute("aria-describedby")).toBeNull();
    expect(password.getAttribute("aria-describedby")).toBeNull();
    expect(identifier.getAttribute("aria-invalid")).not.toBe("true");
    expect(password.getAttribute("aria-invalid")).not.toBe("true");
  });

  it("links and marks both fields invalid on wrong credentials", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 401 })));
    const el = await render();
    const identifier = el.querySelector('[data-testid="login-local-identifier"]') as HTMLInputElement;
    const password = el.querySelector('[data-testid="login-local-password"]') as HTMLInputElement;
    await act(async () => { typeInto(identifier, "someone@example.test"); });
    await act(async () => { typeInto(password, "wrong-password"); });

    const form = el.querySelector('[data-testid="login-local"]') as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    const band = el.querySelector('[data-testid="login-local-error"]') as HTMLElement;
    expect(band, "the error band must be on screen after a 401").not.toBeNull();
    expect(band.id, "the band must carry an id for aria-describedby to reference").toBeTruthy();

    expect(resolvedDescription(identifier), "the identifier's aria-describedby must resolve to the band itself").toBe(band);
    expect(resolvedDescription(password), "the password's aria-describedby must resolve to the band itself").toBe(band);
    expect(band.textContent).toContain("auth.localFailed");

    expect(identifier.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-invalid")).toBe("true");
  });

  it("links both fields but marks neither invalid on a 500", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 500 })));
    const el = await render();
    const identifier = el.querySelector('[data-testid="login-local-identifier"]') as HTMLInputElement;
    const password = el.querySelector('[data-testid="login-local-password"]') as HTMLInputElement;
    await act(async () => { typeInto(identifier, "someone@example.test"); });
    await act(async () => { typeInto(password, "some-password"); });

    const form = el.querySelector('[data-testid="login-local"]') as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    const band = el.querySelector('[data-testid="login-local-error"]') as HTMLElement;
    expect(band).not.toBeNull();
    expect(resolvedDescription(identifier)).toBe(band);
    expect(resolvedDescription(password)).toBe(band);
    expect(identifier.getAttribute("aria-invalid"), "an outage is not a claim about the identifier").not.toBe("true");
    expect(password.getAttribute("aria-invalid"), "an outage is not a claim about the password").not.toBe("true");
  });
});
