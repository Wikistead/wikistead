// @vitest-environment happy-dom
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
    root.render(createElement(SetPasswordForm, { token: "tok", mode: "accept", onDone: vi.fn() }));
  });
  return host;
}

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function submitWith(displayName: string, password: string) {
  const el = await render();
  const name = el.querySelector('[data-testid="set-password-display-name"]') as HTMLInputElement;
  const pw = el.querySelector('[data-testid="set-password-input"]') as HTMLInputElement;
  const confirm = el.querySelector('[data-testid="set-password-confirm"]') as HTMLInputElement;
  await act(async () => { typeInto(name, displayName); });
  await act(async () => { typeInto(pw, password); });
  await act(async () => { typeInto(confirm, password); });

  const form = el.querySelector('[data-testid="set-password"]') as HTMLFormElement;
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  return el;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("seat errors when accepting an invite", () => {
  it("seat_purchase_failed shows the seat purchase error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "could not add a seat for this member", code: "seat_purchase_failed" }), { status: 402 })));

    const el = await submitWith("Guest", "a".repeat(PASSWORD_MIN));

    const band = el.querySelector('[data-testid="set-password-error"]') as HTMLElement;
    expect(band, "error band missing").not.toBeNull();
    expect(band.textContent, "seat purchase error missing").toContain("auth.seatPurchaseFailedLink");
    expect(band.textContent, "should not say the link is dead").not.toContain("auth.linkDead");
  });

  it("seat_limit shows the workspace-full error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "seat limit reached", code: "seat_limit" }), { status: 402 })));

    const el = await submitWith("Guest", "a".repeat(PASSWORD_MIN));

    const band = el.querySelector('[data-testid="set-password-error"]') as HTMLElement;
    expect(band.textContent).toContain("auth.errorSeatFull");
    expect(band.textContent).not.toContain("auth.linkDead");
  });

  it("invalid_token still shows the dead-link error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "invite not available", code: "invalid_token" }), { status: 400 })));

    const el = await submitWith("Guest", "a".repeat(PASSWORD_MIN));

    const band = el.querySelector('[data-testid="set-password-error"]') as HTMLElement;
    expect(band).not.toBeNull();
    expect(band.textContent, "dead-link error missing").toContain("auth.linkDead");
    expect(band.textContent).not.toContain("auth.seatPurchaseFailedLink");
  });
});
