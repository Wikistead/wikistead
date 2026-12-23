// @vitest-environment happy-dom
// Accepting an emailed password invite can require a one-time code sent to the invited address.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { SetPasswordForm, PASSWORD_MIN } = await import("./SetPasswordForm");

let host: HTMLDivElement;
let root: Root;
const PASSWORD = "a".repeat(PASSWORD_MIN);

async function render(props: { needsCode?: boolean; email?: string | null }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(SetPasswordForm, { token: "tok", mode: "accept", onDone: vi.fn(), ...props }));
  });
  return host;
}

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
const q = <T extends Element>(el: Element, id: string) => el.querySelector(`[data-testid="${id}"]`) as T | null;

async function fill(el: Element) {
  await act(async () => { typeInto(q<HTMLInputElement>(el, "set-password-display-name")!, "Invitee"); });
  await act(async () => { typeInto(q<HTMLInputElement>(el, "set-password-input")!, PASSWORD); });
  await act(async () => { typeInto(q<HTMLInputElement>(el, "set-password-confirm")!, PASSWORD); });
}
async function submit(el: Element) {
  await act(async () => { q<HTMLFormElement>(el, "set-password")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("invite address code step", () => {
  it("with needsCode, asks for the code and sends it with the acceptance", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return url.endsWith("/auth/local/accept/code") ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ ok: true }), { status: 201 });
    }));
    const el = await render({ needsCode: true, email: "ada@example.test" });
    expect(q(el, "set-password-code-step"), "the code step is shown").not.toBeNull();
    await fill(el);
    expect(q<HTMLButtonElement>(el, "set-password-submit")!.disabled, "cannot submit without a code").toBe(true);

    await act(async () => { q<HTMLButtonElement>(el, "set-password-send-code")!.click(); });
    expect(calls[0]?.url).toContain("/auth/local/accept/code");
    expect(calls[0]?.body).toEqual({ token: "tok", language: "en" });
    expect(q(el, "set-password-code-sent"), "the person is told the mail went").not.toBeNull();

    await act(async () => { typeInto(q<HTMLInputElement>(el, "set-password-code")!, " 123456 "); });
    await submit(el);
    const accept = calls.find((c) => c.url.endsWith("/auth/local/accept"));
    expect(accept?.body).toMatchObject({ token: "tok", password: PASSWORD, code: "123456" });
  });

  it("without needsCode there is no code step and no code is sent", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    }));
    const el = await render({});
    expect(q(el, "set-password-code-step")).toBeNull();
    await fill(el);
    await submit(el);
    expect(calls[0]?.body).not.toHaveProperty("code");
  });

  it("shows the code step when the server requires it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "enter the code", code: "address_verification_required" }), { status: 403 })));
    const el = await render({});
    await fill(el);
    await submit(el);
    expect(q(el, "set-password-code-step")).not.toBeNull();
    expect(q(el, "set-password-error")!.textContent).toContain("auth.inviteCodeRequired");
    expect(q(el, "set-password-error")!.textContent).not.toContain("auth.linkDead");
  });

  it("a wrong code marks the code field invalid, not the link as dead", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "that code is not valid", code: "invalid_code" }), { status: 400 })));
    const el = await render({ needsCode: true, email: "ada@example.test" });
    await fill(el);
    await act(async () => { typeInto(q<HTMLInputElement>(el, "set-password-code")!, "000000"); });
    await submit(el);
    expect(q(el, "set-password-error")!.textContent).toContain("auth.inviteCodeInvalid");
    expect(q(el, "set-password-code")!.getAttribute("aria-invalid")).toBe("true");
    expect(q(el, "set-password-input")!.getAttribute("aria-invalid")).toBe("false");
  });

  it("explains send failures (rate limit, mail failure)", async () => {
    for (const [status, code, key] of [[429, "code_rate_limited", "auth.inviteCodeRateLimited"], [503, "code_send_failed", "auth.inviteCodeSendFailed"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "x", code }), { status })));
      const el = await render({ needsCode: true, email: "ada@example.test" });
      await act(async () => { q<HTMLButtonElement>(el, "set-password-send-code")!.click(); });
      expect(q(el, "set-password-error")!.textContent, code).toContain(key);
      act(() => root.unmount());
      host.remove();
    }
  });

  it("asks for a new invitation once wrong-code attempts are used up", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "x", code: "code_locked" }), { status: 403 })));
    const el = await render({ needsCode: true, email: "ada@example.test" });
    await fill(el);
    await act(async () => { typeInto(q<HTMLInputElement>(el, "set-password-code")!, "000000"); });
    await submit(el);
    expect(q(el, "set-password-error")!.textContent).toContain("auth.inviteCodeLocked");
    await act(async () => { q<HTMLButtonElement>(el, "set-password-send-code")!.click(); });
    expect(q(el, "set-password-error")!.textContent).toContain("auth.inviteCodeLocked");
    expect(q(el, "set-password-error")!.textContent).not.toContain("auth.linkDead");
  });

  it("explains when the workspace cannot send the code", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "x", code: "address_proof_unavailable" }), { status: 403 })));
    const el = await render({});
    await fill(el);
    await submit(el);
    expect(q(el, "set-password-error")!.textContent).toContain("auth.inviteAddressProofUnavailable");
    expect(q(el, "set-password-error")!.textContent).not.toContain("auth.linkDead");
  });

  it("drops the code step when the server says no code is needed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ required: false }), { status: 200 })));
    const el = await render({ needsCode: true, email: "ada@example.test" });
    await act(async () => { q<HTMLButtonElement>(el, "set-password-send-code")!.click(); });
    expect(q(el, "set-password-code-step")).toBeNull();
  });
});
