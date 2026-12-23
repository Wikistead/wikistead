// Stance switches (second-factor requirement, SSO required) ask for confirmation in both directions
// instead of writing on click.
import { describe, it, expect } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("stance switches confirm in both directions", () => {

  it("both directions of both stances have something to say", () => {
    // Each of the four sentences must name what changes. A bare "are you sure" is not enough.
    const keys = [
      "secondFactorEnableConfirm", "secondFactorDisableConfirm",
      "ssoRequiredEnableConfirm", "ssoRequiredDisableConfirm",
    ];
    for (const [lang, loc] of [["en", en], ["ja", ja]] as const) {
      for (const k of keys) {
        const copy = (loc as unknown as { adminAuth: Record<string, string> }).adminAuth[k];
        expect(copy, `${lang}.adminAuth.${k} exists`).toBeTruthy();
        expect(copy!.length, `${lang}.${k} says more than a word`).toBeGreaterThan(30);
      }
    }
    // The four sentences are distinct.
    const distinct = new Set(keys.map((k) => (en as unknown as { adminAuth: Record<string, string> }).adminAuth[k]));
    expect(distinct.size, "four situations, four sentences").toBe(4);
  });
});
