// @vitest-environment happy-dom
// The sign-in screen renders at once and moves to the canonical host only while no sign-in has begun.
// Each case where it must not move is tested with a late origin answer.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../data/apiClient", () => ({ assetUrl: (p: string) => p, apiFetch: vi.fn(async () => null) }));
vi.mock("../data/queries", () => ({ useBranding: () => ({ data: { productName: "Wikistead", displayName: "Acme" } }) }));
vi.mock("./ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("./LanguageToggle", () => ({ LanguageToggle: () => null }));
vi.mock("./BrandLockup", () => ({ TenantBrand: () => null }));

const { LoginScreen } = await import("./LoginScreen");
const { resetCanonicalMoveForTests } = await import("../session/canonical-move");

const SLUG = "https://acme.wikistead.com";
const CANON = "https://wiki.acme.example";
const setUrl = (u: string) => (window as unknown as { happyDOM: { setURL: (u: string) => void } }).happyDOM.setURL(u);

let replace: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;
let releaseOptions: () => void;
let optionsBody: unknown;
let probeCalls: string[];
let probeOutcome: "ok" | "reject";
let releaseProbe: (() => void) | null;

const LOCAL_AND_SSO = { methods: ["oidc"], connections: [{ id: "c1", kind: "local", label: null, brand: null }, { id: "c2", kind: "oidc", label: "Acme SSO", brand: null }] };

beforeEach(() => {
  resetCanonicalMoveForTests();
  window.sessionStorage.clear();
  setUrl(`${SLUG}/login`);
  replace = vi.fn();
  Object.defineProperty(window.location, "replace", { configurable: true, writable: true, value: replace });
  probeCalls = [];
  probeOutcome = "ok";
  releaseProbe = null;
  optionsBody = { ...LOCAL_AND_SSO, canonicalOrigin: CANON };
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url === "/auth/login-options") return new Promise((res) => { releaseOptions = () => res({ ok: true, json: async () => optionsBody }); });
    if (init?.mode === "no-cors") {
      probeCalls.push(url);
      return new Promise((res, rej) => {
        const settle = () => (probeOutcome === "ok" ? res({ type: "opaque" }) : rej(new TypeError("Failed to fetch")));
        if (releaseProbe === null) releaseProbe = settle; // held until the test lets it go
      });
    }
    if (url === "/auth/local/login") return Promise.resolve({ ok: true, status: 200, json: async () => ({ factor: "required", kinds: ["totp"], recovery: false }) });
    return Promise.resolve({ ok: false, status: 500, json: async () => null });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

async function mount() {
  root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root.render(createElement(QueryClientProvider, { client: qc }, createElement(LoginScreen))); });
}
// Wait several macrotasks, since react-query notifies on a timer before React renders.
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
async function answerOptions() { await act(async () => { releaseOptions(); await settle(); }); }
async function finishProbe() {
  await act(async () => { releaseProbe?.(); await settle(); });
}
function type(testId: string, value: string) {
  const el = host.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  return act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
}

describe("the sign-in screen and the canonical host", () => {
  it("renders the form first, then moves to the exact address", async () => {
    await mount();
    expect(host.querySelector('[data-testid="login-card"]')).not.toBeNull(); // never gated on the answer
    expect(replace).not.toHaveBeenCalled();
    await answerOptions();
    await vi.waitFor(() => expect(probeCalls).toHaveLength(1));
    await finishProbe();
    expect(probeCalls).toEqual([`${CANON}/`]);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(`${CANON}/login`);
  });

  it("does not move once the user starts typing", async () => {
    await mount();
    await answerOptions();
    await vi.waitFor(() => expect(probeCalls).toEqual([`${CANON}/`]));
    await type("login-local-password", "x");
    await finishProbe();
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not move once a provider button was pressed", async () => {
    await mount();
    await answerOptions();
    await vi.waitFor(() => expect(probeCalls).toHaveLength(1));
    const press = host.querySelector('[data-testid="login-more"]') ? null : host.querySelector('[data-testid="login-signin"]');
    expect(press, "the primary provider button must be on screen for this test to mean anything").not.toBeNull();
    await act(async () => { (press as HTMLButtonElement).click(); });
    await finishProbe();
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not move once a password was accepted and a second factor is pending", async () => {
    await mount();
    await answerOptions();
    await vi.waitFor(() => expect(probeCalls).toHaveLength(1));
    await type("login-local-identifier", "a@acme.example");
    await type("login-local-password", "correct horse");
    await act(async () => { (host.querySelector('[data-testid="login-local-submit"]') as HTMLButtonElement).click(); await settle(); });
    expect(host.querySelector('[data-testid="login-local"]'), "the password form has handed over to the factor step").toBeNull();
    await finishProbe();
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not move without an origin in the answer", async () => {
    optionsBody = { ...LOCAL_AND_SSO, canonicalOrigin: null };
    await mount(); await answerOptions(); await finishProbe();
    expect(probeCalls).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it("stays on the form when the probe fails", async () => {
    probeOutcome = "reject";
    await mount(); await answerOptions(); await finishProbe();
    expect(probeCalls).toEqual([`${CANON}/`]);
    expect(replace).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="login-card"]')).not.toBeNull();
  });

  it("does not move on the announced host itself", async () => {
    setUrl(`${CANON}/login`);
    await mount(); await answerOptions(); await finishProbe();
    expect(probeCalls).toEqual([]);
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not move twice in the same tab", async () => {
    window.sessionStorage.setItem("wks.canonicalMoved", "1");
    await mount(); await answerOptions(); await finishProbe();
    expect(replace).not.toHaveBeenCalled();
  });
});
