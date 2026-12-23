// @vitest-environment happy-dom
// SetPasswordForm's password fields reference the error band via aria-describedby. Only field errors
// (`weak`, `mismatch`) set aria-invalid. Link and server errors don't.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SetPasswordForm, PASSWORD_MIN } = await import("./SetPasswordForm");

let host: HTMLDivElement;
let root: Root;

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(SetPasswordForm, { token: "tok", mode: "reset", onDone: vi.fn() }));
  });
  return host;
}

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

// aria-describedby is a list of ids: the field's hint (if any) plus the error band (if any).
function describedIds(input: HTMLElement): string[] {
  return (input.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
}
function resolvedDescription(input: HTMLElement): Element | null {
  const band = document.querySelector('[data-testid="set-password-error"]');
  return band && describedIds(input).includes(band.id) ? band : null;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("set-password form error accessibility", () => {
  it("without an error, no field references a band or is invalid", async () => {
    const el = await render();
    const pw = el.querySelector('[data-testid="set-password-input"]') as HTMLInputElement;
    const confirm = el.querySelector('[data-testid="set-password-confirm"]') as HTMLInputElement;
    expect(describedIds(pw).filter((id) => id === "set-password-error-band")).toEqual([]);
    expect(describedIds(confirm)).toEqual([]);
    for (const id of describedIds(pw)) expect(document.getElementById(id), `dangling id ${id}`).not.toBeNull();
    expect(pw.getAttribute("aria-invalid")).not.toBe("true");
    expect(confirm.getAttribute("aria-invalid")).not.toBe("true");
  });

  it("a mismatch references the band from both fields and marks both invalid", async () => {
    const el = await render();
    const pw = el.querySelector('[data-testid="set-password-input"]') as HTMLInputElement;
    const confirm = el.querySelector('[data-testid="set-password-confirm"]') as HTMLInputElement;
    await act(async () => { typeInto(pw, "a".repeat(PASSWORD_MIN)); });
    await act(async () => { typeInto(confirm, "b".repeat(PASSWORD_MIN)); });

    const form = el.querySelector('[data-testid="set-password"]') as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    const band = el.querySelector('[data-testid="set-password-error"]') as HTMLElement;
    expect(band, "the error band must render on a mismatch").not.toBeNull();
    expect(band.id, "band has no id").toBeTruthy();

    expect(resolvedDescription(pw), "password field does not reference the band").toBe(band);
    expect(resolvedDescription(confirm), "confirm field does not reference the band").toBe(band);
    expect(band.textContent).toContain("auth.passwordMismatch");

    expect(pw.getAttribute("aria-invalid")).toBe("true");
    expect(confirm.getAttribute("aria-invalid")).toBe("true");
  });

  it("an invalid link references the band but marks neither field invalid", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "invalid_token" }), { status: 400 })));
    const el = await render();
    const pw = el.querySelector('[data-testid="set-password-input"]') as HTMLInputElement;
    const confirm = el.querySelector('[data-testid="set-password-confirm"]') as HTMLInputElement;
    const same = "a".repeat(PASSWORD_MIN);
    await act(async () => { typeInto(pw, same); });
    await act(async () => { typeInto(confirm, same); });

    const form = el.querySelector('[data-testid="set-password"]') as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

    const band = el.querySelector('[data-testid="set-password-error"]') as HTMLElement;
    expect(band).not.toBeNull();
    expect(band.textContent).toContain("auth.linkDead");
    expect(resolvedDescription(pw)).toBe(band);
    expect(resolvedDescription(confirm)).toBe(band);
    expect(pw.getAttribute("aria-invalid"), "password field marked invalid").not.toBe("true");
    expect(confirm.getAttribute("aria-invalid"), "confirm field marked invalid").not.toBe("true");
  });
});
