// @vitest-environment happy-dom
// Choosing a passkey opens the browser prompt on that click. Choosing a code only reveals a field. The
// rule lives with the factor kind (settings/factor-kind.ts) and both screens use it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));
const copy = (key: string): string => lookup(bundles.en, key) as string;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (k: string, v?: Record<string, string>) => (copy(k) ?? k).replace(/\{\{(\w+)\}\}/g, (_m, n) => v?.[n] ?? ""),
    i18n: { language: "en" },
  }),
}));
const startAuthentication = vi.fn(async () => ({ id: "assertion" }));
vi.mock("@simplewebauthn/browser", () => ({ startRegistration: vi.fn(), startAuthentication }));

const { FactorStep } = await import("./FactorStep");
const { proofBeginsOnChoice } = await import("../settings/factor-kind");

/** Every POST the screen makes, in order. */
let posted: string[] = [];
beforeEach(() => {
  posted = [];
  // happy-dom has no WebAuthn, and the screen hides passkeys the browser cannot use.
  (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = class {};
  startAuthentication.mockClear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    posted.push(new URL(url, "http://localhost").pathname);
    // Options for the ceremony, then a response that never resolves, so the test stays on the screen.
    return { ok: true, json: async () => ({ options: {} }) } as unknown as Response;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

/** Renders the step with a choice of factors and returns its buttons. */
function door(kinds: string[]) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => { root.render(createElement(FactorStep as never, { stage: "required", kinds, recovery: false, returnTo: "/" })); });
  return {
    click: (testid: string) => {
      const el = host.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null;
      expect(el, `the screen has a ${testid}`).not.toBeNull();
      act(() => { el!.click(); });
    },
    has: (testid: string) => host.querySelector(`[data-testid="${testid}"]`) !== null,
    text: () => host.textContent ?? "",
    done: () => { act(() => root.unmount()); host.remove(); },
  };
}

describe("picking a passkey starts the ceremony", () => {
  it("opens the browser prompt on the chooser's click", async () => {
    const d = door(["totp", "passkey"]);
    try {
      d.click("login-factor-choose-passkey");
      await act(async () => { await Promise.resolve(); });
      // The call list must be non-empty without any second button being pressed.
      // Match the suffix, since `assetUrl` adds the API prefix.
      expect(posted.join(" "), `the choice should request assertion options, called: ${posted.join(", ")}`)
        .toContain("/auth/local/factor/passkey/options");
    } finally { d.done(); }
  });

  it("waits for a code to be typed", () => {
    const d = door(["totp", "passkey"]);
    try {
      d.click("login-factor-choose-totp");
      expect(posted, "choosing a code calls nothing").toEqual([]);
      expect(d.has("login-factor-code"), "it revealed the field instead").toBe(true);
    } finally { d.done(); }
  });

  it("offers a retry button after the prompt is dismissed", async () => {
    startAuthentication.mockRejectedValueOnce(new Error("user cancelled"));
    const d = door(["totp", "passkey"]);
    try {
      d.click("login-factor-choose-passkey");
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(d.has("login-factor-passkey"), "no way to try again").toBe(true);
      expect(d.text()).toContain(copy("auth.factorPresentPasskeyAgain"));
    } finally { d.done(); }
  });

  it("with a single factor, starts on the first button press and not on arrival", async () => {
    const d = door(["passkey"]);
    try {
      expect(posted, "arriving at the sign-in page must not start a ceremony nobody asked for").toEqual([]);
      d.click("login-factor-passkey");
      await act(async () => { await Promise.resolve(); });
      expect(posted.join(" "), `it called: ${posted.join(", ")}`).toContain("/auth/local/factor/passkey/options");
    } finally { d.done(); }
  });

  it("defines the rule on the factor kind", () => {
    expect(proofBeginsOnChoice("passkey")).toBe(true);
    expect(proofBeginsOnChoice("totp")).toBe(false);
    expect(proofBeginsOnChoice("password")).toBe(false);
  });
});

// The recovery-code screen follows the same rule. Tested through its handler, since the panel needs a
// query client, a member and a live challenge to mount.
describe("the recovery-code screen picks the same way", () => {
  it("presents a passkey as soon as it is chosen", async () => {
    const { pickReauthMethod } = await import("../settings/RecoveryCodesPanel");
    const calls: string[] = [];
    pickReauthMethod("passkey" as never, {
      setMethod: () => calls.push("set"), resetProof: () => calls.push("reset"), present: () => calls.push("present"),
    });
    expect(calls, "the ceremony started on the choice").toContain("present");
  });

  it("does not start anything when a code is chosen", async () => {
    const { pickReauthMethod } = await import("../settings/RecoveryCodesPanel");
    const calls: string[] = [];
    for (const m of ["totp", "password"]) {
      pickReauthMethod(m as never, {
        setMethod: () => calls.push(`set:${m}`), resetProof: () => calls.push(`reset:${m}`), present: () => calls.push(`present:${m}`),
      });
    }
    expect(calls.filter((c) => c.startsWith("present")), "a typed proof must not start anything").toEqual([]);
  });

  it("starts nothing when going back to the chooser", async () => {
    // `onPick(null)` is "use another method" and must not fall into the passkey branch.
    const { pickReauthMethod } = await import("../settings/RecoveryCodesPanel");
    let presented = 0;
    pickReauthMethod(null, { setMethod: () => {}, resetProof: () => {}, present: () => { presented += 1; } });
    expect(presented).toBe(0);
  });
});
