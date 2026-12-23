// @vitest-environment happy-dom
// Re-authentication form shown before recovery codes are created: visible labels, consistent button
// verbs, and only the proofs the member actually holds.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup as lookupKey } from "../test/catalog";

const bundles = Object.fromEntries(["en", "ja"].map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));

/** Language for the next render, using the real locale bundles. */
let lang = "en";
const lookup = (key: string) => lookupKey(bundles[lang], key);

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => lookup(k) ?? k, i18n: { language: lang } }) }));
vi.mock("../data/queries", () => ({
  useMyRecoveryCodes: () => ({}), useMintRecoveryCodes: () => ({}),
  useRecoveryReauthChallenge: () => ({}), useMyFactors: () => ({}),
}));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn() }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { RecoveryReauthForm, proofsHeld, initialMethod } = await import("./RecoveryCodesPanel");

type Method = "totp" | "passkey" | "password";

/** Renders the form for a member holding `methods`, at `method` (null = still choosing). */
const render = (l: string, methods: Method[], method: Method | null) => {
  lang = l;
  document.body.innerHTML = renderToStaticMarkup(createElement(RecoveryReauthForm, {
    method, methods, proving: { code: "", password: "" }, onChange: () => {}, onPick: () => {},
    busy: false, passkeyBusy: false, onSubmit: () => {}, onPasskey: () => {}, onCancel: () => {},
  }));
  return document.body;
};

const ALL: Method[] = ["totp", "passkey", "password"];

describe("re-authentication form labels", () => {
  it("names each field with a visible label, not a placeholder", () => {
    for (const l of ["en", "ja"]) {
      for (const [method, key, testid] of [
        ["totp", "recoveryReauthTotp", "recovery-reauth-code"],
        ["password", "recoveryReauthPassword", "recovery-reauth-password"],
      ] as const) {
        const body = render(l, ALL, method);
        expect(body.textContent ?? "", `${l}: ${method} has a visible label`)
          .toContain(bundles[l].account[key]);
        // The label must wrap its field so screen readers associate them.
        const field = body.querySelector(`[data-testid="${testid}"]`);
        expect(field, `${l}: ${testid} is on screen`).not.toBeNull();
        expect(field?.closest("label"), `${l}: ${testid} sits inside its label`).not.toBeNull();
      }
    }
  });

  it("uses the same create verb on the submit and passkey buttons", () => {
    for (const l of ["en", "ja"]) {
      const verb = l === "ja" ? "作成" : "Create";
      const submit = render(l, ALL, "totp").querySelector('[data-testid="recovery-reauth-submit"]')?.textContent ?? "";
      const passkey = render(l, ALL, "passkey").querySelector('[data-testid="recovery-reauth-passkey"]')?.textContent ?? "";
      expect(submit, `${l}: the submit button creates`).toContain(verb);
      expect(passkey, `${l}: the passkey button creates too`).toContain(verb);
      expect(passkey, `${l}: the passkey button does not say confirm`).not.toMatch(/確認する|instead/i);
    }
  });
});

describe("offered proofs", () => {
  /** Every control that names a method, at either stage. */
  const offered = (body: HTMLElement) => ({
    chooser: ALL.filter((m) => body.querySelector(`[data-testid="recovery-reauth-choose-${m}"]`)),
    code: !!body.querySelector('[data-testid="recovery-reauth-code"]'),
    password: !!body.querySelector('[data-testid="recovery-reauth-password"]'),
    passkey: !!body.querySelector('[data-testid="recovery-reauth-passkey"]'),
  });

  it("never shows a password box to a member without a password", () => {
    for (const l of ["en", "ja"]) {
      const chooser = offered(render(l, ["totp", "passkey"], null));
      expect(chooser.chooser, `${l}: only the two proofs they hold are offered`).toEqual(["totp", "passkey"]);
      expect(chooser.password, `${l}: no password box at the chooser`).toBe(false);
      expect(offered(render(l, ["totp", "passkey"], "totp")).password, `${l}: nor once a method is picked`).toBe(false);
    }
  });

  it("skips the chooser when the member has only a password", () => {
    const body = render("en", ["password"], "password");
    expect(body.querySelector('[data-testid="recovery-reauth-choices"]'), "no chooser at all").toBeNull();
    expect(offered(body).password, "the password field is shown").toBe(true);
    expect(offered(body).code, "no code field").toBe(false);
    expect(offered(body).passkey, "no passkey button").toBe(false);
    expect(body.querySelector('[data-testid="recovery-reauth-back"]'), "no back button").toBeNull();
  });

  it("lets a member with several proofs pick one and go back", () => {
    const chooser = render("en", ALL, null);
    expect(offered(chooser).chooser, "all three are offered").toEqual(ALL);
    expect(offered(chooser).code, "no code box while choosing").toBe(false);
    expect(offered(chooser).password, "no password box while choosing").toBe(false);

    const picked = render("en", ALL, "totp");
    expect(offered(picked).code, "the chosen proof's input is shown").toBe(true);
    expect(offered(picked).password, "and only that one").toBe(false);
    expect(picked.querySelector('[data-testid="recovery-reauth-back"]'), "a way back to the others").not.toBeNull();
  });

  it("shows the prompt without an \"any one of these\" clause", () => {
    for (const l of ["en", "ja"]) {
      const prompt = bundles[l].account.recoveryReauthPrompt as string;
      expect(render(l, ALL, null).textContent ?? "", `${l}: the prompt is on screen`).toContain(prompt);
      expect(prompt, `${l}: does not say "any one of these"`).not.toMatch(l === "ja" ? /どれか 1 つ|いずれか 1 つ/ : /any one/i);
    }
  });
});

describe("proofsHeld and initialMethod", () => {
  const totp = { kind: "totp", confirmedAt: "2026-01-01T00:00:00Z" };
  const passkey = { kind: "passkey", confirmedAt: "2026-01-01T00:00:00Z" };

  it("includes the password only when the server reports one", () => {
    expect(proofsHeld({ factors: [totp], hasPassword: false, webauthn: true }),
      "no password").toEqual(["totp"]);
    expect(proofsHeld({ factors: [totp], hasPassword: true, webauthn: true }),
      "with a password").toEqual(["totp", "password"]);
  });

  it("ignores unconfirmed factors", () => {
    expect(proofsHeld({ factors: [{ kind: "totp", confirmedAt: null }], hasPassword: true, webauthn: true }))
      .toEqual(["password"]);
  });

  it("starts at the only proof when there is exactly one", () => {
    expect(initialMethod(["password"]), "single proof").toBe("password");
    expect(initialMethod(["totp", "password"]), "two proofs").toBeNull();
    expect(initialMethod([]), "no proofs").toBeNull();
  });

  it("excludes passkeys when WebAuthn is unavailable", () => {
    expect(proofsHeld({ factors: [passkey], hasPassword: false, webauthn: false }),
      "no passkey without WebAuthn").toEqual([]);
    expect(proofsHeld({ factors: [passkey], hasPassword: false, webauthn: true })).toEqual(["passkey"]);
  });
});

describe("recovery code notes", () => {
  it("puts the storage advice in the explainer above the codes", () => {
    expect(bundles.en.account.recoveryExplainer, "en: says where not to keep them")
      .toMatch(/other than the device/i);
    expect(bundles.ja.account.recoveryExplainer, "ja: says where not to keep them")
      .toMatch(/2 要素認証に使う端末とは別/);
    // A second factor may be a passkey on a laptop, so the advice must not assume a phone.
    for (const l of ["en", "ja"]) {
      expect(bundles[l].account.recoveryExplainer, `${l}: no phone premise`).not.toMatch(/phone|スマートフォン/);
    }
  });
});
