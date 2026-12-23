// @vitest-environment happy-dom
// FactorStep's code box and recovery-code box link to the error band with `aria-describedby`.
// `aria-invalid` is set only on the box whose input was wrong, never for an outage.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication: vi.fn() }));

const { FactorStep } = await import("./FactorStep");

let host: HTMLDivElement;
let root: Root;

async function render(props: { stage: "required" | "enrolment-required"; kinds?: string[]; recovery?: boolean }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(FactorStep, { returnTo: "/", ...props }));
  });
  return host;
}

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function resolvedDescription(input: HTMLElement): Element | null {
  const id = input.getAttribute("aria-describedby");
  return id ? document.getElementById(id) : null;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
});

describe("second-factor error ARIA", () => {
  it("leaves the code box without aria-invalid or a description before any error", async () => {
    // A single accepted kind (`["totp"]`) skips the chooser and goes straight to the code box.
    const el = await render({ stage: "required", kinds: ["totp"], recovery: false });
    const code = el.querySelector('[data-testid="login-factor-code"]') as HTMLInputElement;
    expect(code, "the code box must render for a single-kind member").not.toBeNull();
    expect(code.getAttribute("aria-describedby")).toBeNull();
    expect(code.getAttribute("aria-invalid")).not.toBe("true");
  });

  it("a wrong code ties the box to a live band id and marks it invalid", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ code: "factor_code_invalid" }), { status: 400 })));
    const el = await render({ stage: "required", kinds: ["totp"], recovery: false });
    const code = el.querySelector('[data-testid="login-factor-code"]') as HTMLInputElement;
    await act(async () => { typeInto(code, "000000"); });

    const submit = el.querySelector('[data-testid="login-factor-submit"]') as HTMLButtonElement;
    await act(async () => { submit.click(); });

    const band = el.querySelector('[data-testid="login-factor-error"]') as HTMLElement;
    expect(band, "the error band must render for a refused code").not.toBeNull();
    expect(band.id).toBeTruthy();
    expect(resolvedDescription(code), "aria-describedby must resolve to the live band").toBe(band);
    expect(band.textContent).toContain("account.factorCodeWrong");
    expect(code.getAttribute("aria-invalid")).toBe("true");
  });

  it("an outage describes the code box but does not mark it invalid", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 500 })));
    const el = await render({ stage: "required", kinds: ["totp"], recovery: false });
    const code = el.querySelector('[data-testid="login-factor-code"]') as HTMLInputElement;
    await act(async () => { typeInto(code, "123456"); });

    const submit = el.querySelector('[data-testid="login-factor-submit"]') as HTMLButtonElement;
    await act(async () => { submit.click(); });

    const band = el.querySelector('[data-testid="login-factor-error"]') as HTMLElement;
    expect(band).not.toBeNull();
    expect(resolvedDescription(code)).toBe(band);
    expect(code.getAttribute("aria-invalid"), "an outage is not a claim about the typed code").not.toBe("true");
  });

  it("a bad recovery code ties the recovery box (not the code box) to the band", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 400 })));
    const el = await render({ stage: "required", kinds: ["totp"], recovery: true });
    await act(async () => {
      (el.querySelector('[data-testid="login-recovery-open"]') as HTMLButtonElement).click();
    });
    const recoveryInput = el.querySelector('[data-testid="login-recovery-code"]') as HTMLInputElement;
    await act(async () => { typeInto(recoveryInput, "not-a-real-code"); });
    await act(async () => {
      (el.querySelector('[data-testid="login-recovery-submit"]') as HTMLButtonElement).click();
    });

    const band = el.querySelector('[data-testid="login-factor-error"]') as HTMLElement;
    expect(band).not.toBeNull();
    expect(band.textContent).toContain("auth.recoveryCodeFailed");
    expect(resolvedDescription(recoveryInput)).toBe(band);
    expect(recoveryInput.getAttribute("aria-invalid")).toBe("true");
  });
});
