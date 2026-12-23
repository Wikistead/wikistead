// @vitest-environment happy-dom
// A recovery code replaces the second factor for one sign-in and is consumed. Other factors and codes
// remain. Covers the remaining-count notice, the low-codes prompt, and the explicit reset action.
import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { lookup } from "../test/catalog";

// All shipped locales: NIST SP 800-63B-4 §4.2 requires telling the member the count and prompting.
const LANGS = ["en", "ja", "de", "es", "fr", "it", "ko", "nl", "pt-BR", "ru", "uk", "zh-Hans"] as const;
const bundles = Object.fromEntries(LANGS.map((l) =>
  [l, JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales", `${l}.json`), "utf8"))]));

let lang: string = "en";
const get = (key: string): unknown => lookup(bundles[lang], key);
/** A small i18next stand-in: plural suffix by the locale's own rules, then `{{x}}` interpolation. */
const t = (key: string, opts?: Record<string, unknown>): string => {
  let raw = get(key);
  if (raw === undefined && typeof opts?.count === "number") {
    const cat = new Intl.PluralRules(lang).select(opts.count);
    raw = get(`${key}_${cat}`) ?? get(`${key}_other`);
  }
  if (typeof raw !== "string") return key;
  return raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts?.[k] ?? ""));
};

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t, i18n: { language: lang } }) }));

/** what the panels' queries answer in the test at hand */
const state: {
  set: { remaining: number; low: boolean; enabled: boolean; hasPassword: boolean };
  factors: { kind: string; confirmedAt: string | null }[];
} = { set: { remaining: 10, low: false, enabled: true, hasPassword: true }, factors: [] };

vi.mock("../data/queries", () => ({
  useMyRecoveryCodes: () => ({ data: state.set }),
  useMyFactors: () => ({ data: { factors: state.factors, appliesToMe: true } }),
  useMintRecoveryCodes: () => ({ isPending: false }),
  useRecoveryReauthChallenge: () => ({ isPending: false }),
  useResetFactors: () => ({ isPending: false }),
}));
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn() }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { RecoveryUsedNotice, recoveryFollowUp } = await import("./FactorStep");
const { RecoveryCodesPanel } = await import("../settings/RecoveryCodesPanel");
const { ResetFactorsPanel } = await import("../settings/ResetFactorsPanel");

const mount = (l: string, el: ReturnType<typeof createElement>) => {
  lang = l;
  document.body.innerHTML = renderToStaticMarkup(el);
  return document.body;
};
const q = (root: HTMLElement, id: string) => root.querySelector(`[data-testid="${id}"]`);

describe("after signing in with a recovery code", () => {
  // `t` falls back to the key, so the tests below can't detect a missing string on their own.
  it("every locale has strings for the count, the prompt and continue", () => {
    const KEYS: [string, Record<string, unknown>?][] = [
      ["auth.recoveryUsedBody", { count: 9 }], ["auth.recoveryUsedNone"], ["auth.recoveryLowWarning"], ["auth.recoveryRemintNow"],
      ["auth.recoveryLater"], ["auth.recoveryContinue"], ["account.recoveryLow", { count: 2 }], ["account.recoveryRemint"],
    ];
    for (const l of LANGS) {
      lang = l;
      for (const [key, opts] of KEYS) {
        const s = t(key, opts);
        expect(s, `${l}: ${key}`).not.toBe(key);
        expect(s.trim().length, `${l}: ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("reads the server's count, or returns null when none was sent", () => {
    expect(recoveryFollowUp({ ok: true, returnTo: "/x", recoveryRemaining: 3, recoveryLow: true }))
      .toEqual({ remaining: 3, low: true, returnTo: "/x" });
    expect(recoveryFollowUp({ ok: true, returnTo: "/x" }), "no count should mean no notice").toBeNull();
  });

  it("shows the remaining count without a prompt while plenty remain", () => {
    for (const l of LANGS) {
      const body = mount(l, createElement(RecoveryUsedNotice, { remaining: 9, low: false, onRemint: () => {}, onContinue: () => {} }));
      expect(q(body, "login-recovery-remaining")?.textContent, l).toBe(t("auth.recoveryUsedBody", { count: 9 }));
      expect(q(body, "login-recovery-remaining")?.textContent, `${l}: count missing`).toContain("9");
      expect(q(body, "login-recovery-low"), `${l}: unexpected low prompt`).toBeNull();
      expect(q(body, "login-recovery-continue")?.textContent).toBe(t("auth.recoveryContinue"));
    }
  });

  it("prompts for a new set when low, and 'later' continues", () => {
    for (const l of LANGS) {
      const body = mount(l, createElement(RecoveryUsedNotice, { remaining: 3, low: true, onRemint: () => {}, onContinue: () => {} }));
      expect(q(body, "login-recovery-low")?.textContent, l).toContain(t("auth.recoveryLowWarning"));
      expect(q(body, "login-recovery-remint")?.textContent).toBe(t("auth.recoveryRemintNow"));
      expect(q(body, "login-recovery-continue")?.textContent, `${l}: continue button missing`).toBe(t("auth.recoveryLater"));
    }
    lang = "ja";
    expect(t("auth.recoveryRemintNow")).toBe("再発行する");
  });

  it("says when none are left", () => {
    const body = mount("en", createElement(RecoveryUsedNotice, { remaining: 0, low: false, onRemint: () => {}, onContinue: () => {} }));
    expect(q(body, "login-recovery-remaining")?.textContent).toBe(t("auth.recoveryUsedNone"));
  });

  // The replacement code is sent once and shown only here.
  it("reads the replacement code only when it is a non-empty string", () => {
    expect(recoveryFollowUp({ ok: true, recoveryRemaining: 10, recoveryLow: false, recoveryReplacement: "ABCD-EFGH-JKMN-PQRS" }))
      .toEqual({ remaining: 10, low: false, replacement: "ABCD-EFGH-JKMN-PQRS" });
    expect(recoveryFollowUp({ ok: true, recoveryRemaining: 9, recoveryReplacement: "" })?.replacement).toBeUndefined();
    expect(recoveryFollowUp({ ok: true, recoveryRemaining: 9, recoveryReplacement: 42 })?.replacement).toBeUndefined();
  });

  it("shows the replacement code once with the count and a note", () => {
    for (const l of LANGS) {
      const body = mount(l, createElement(RecoveryUsedNotice, {
        remaining: 10, low: false, replacement: "ABCD-EFGH-JKMN-PQRS", onRemint: () => {}, onContinue: () => {},
      }));
      expect(q(body, "login-recovery-replacement-value")?.textContent, l).toBe("ABCD-EFGH-JKMN-PQRS");
      expect(q(body, "login-recovery-replacement")?.textContent, `${l}: copy-once note missing`).toContain(t("common.copyOnce"));
      expect(q(body, "login-recovery-replacement-note")?.textContent, l).toBe(t("auth.recoveryReplacementNote"));
      expect(q(body, "login-recovery-remaining")?.textContent, l).toBe(t("auth.recoveryReplacedBody", { count: 10 }));
      expect(t("auth.recoveryReplacedBody", { count: 10 }), `${l}: string missing`).not.toBe("auth.recoveryReplacedBody");
      expect(t("auth.recoveryReplacementNote"), `${l}: string missing`).not.toBe("auth.recoveryReplacementNote");
      expect(q(body, "login-recovery-continue")?.textContent).toBe(t("auth.recoveryContinue"));
    }
  });

  it("shows no replacement box when none was sent", () => {
    const body = mount("en", createElement(RecoveryUsedNotice, { remaining: 9, low: false, onRemint: () => {}, onContinue: () => {} }));
    expect(q(body, "login-recovery-replacement")).toBeNull();
    expect(q(body, "login-recovery-remaining")?.textContent).toBe(t("auth.recoveryUsedBody", { count: 9 }));
  });

  it("the pre-sign-in warning does not say a code removes every factor", () => {
    for (const l of LANGS) {
      lang = l;
      const warning = t("auth.recoveryCodeWarning");
      expect(warning, l).not.toMatch(/removes every second factor|すべて解除/);
    }
  });
});

describe("the security tab", () => {
  const ONE_FACTOR = [{ kind: "totp", confirmedAt: "2026-10-13T00:00:00Z" }];

  it("shows a regenerate prompt when codes are low", () => {
    state.factors = ONE_FACTOR;
    state.set = { remaining: 2, low: true, enabled: true, hasPassword: true };
    for (const l of LANGS) {
      const body = mount(l, createElement(RecoveryCodesPanel));
      expect(q(body, "recovery-low")?.textContent, l).toContain(t("account.recoveryLow", { count: 2 }));
      expect(q(body, "recovery-status"), `${l}: plain count should be replaced by the prompt`).toBeNull();
    }
    state.set = { remaining: 8, low: false, enabled: true, hasPassword: true };
    const calm = mount("en", createElement(RecoveryCodesPanel));
    expect(q(calm, "recovery-low"), "unexpected low prompt").toBeNull();
    expect(q(calm, "recovery-status")?.textContent).toBe(t("account.recoveryRemaining", { count: 8 }));
  });

  it("offers resetting all two-factor authentication as a separate action", () => {
    state.factors = ONE_FACTOR;
    state.set = { remaining: 10, low: false, enabled: true, hasPassword: true };
    const body = mount("ja", createElement(ResetFactorsPanel));
    expect(q(body, "factors-reset-open")?.textContent).toBe("すべての 2 要素認証をリセット");
    expect(q(body, "factors-reset-explainer")?.textContent).toBe(t("account.factorsResetExplainer"));
  });

  it("does not offer the reset to a member with nothing to reset", () => {
    state.factors = [];
    const body = mount("en", createElement(ResetFactorsPanel));
    expect(q(body, "factors-reset-panel")).toBeNull();
  });
});
