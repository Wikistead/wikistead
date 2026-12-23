// The stance-narrowing confirmation has its own `_zero` sentence that does not mention people or
// sign-out. `_zero` is resolved before plural rules, so Japanese (only `other`) gets it too.
import { describe, it, expect, beforeAll } from "vitest";
import i18next, { type i18n as I18n } from "i18next";
import en from "./locales/en.json";
import ja from "./locales/ja.json";

const KEY = "adminAuth.stanceConfirmSweep";
let i18n: I18n;

beforeAll(async () => {
  // Same resources and fallback as `./index.ts`, without the React binding and language detection.
  i18n = i18next.createInstance();
  await i18n.init({
    resources: { en: { translation: en }, ja: { translation: ja } },
    lng: "en",
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });
});

describe("the sweep sentence at zero", () => {
  for (const lng of ["en", "ja"] as const) {
    it(`says nobody is affected in ${lng} and promises to sign nobody out`, async () => {
      await i18n.changeLanguage(lng);
      const zero = i18n.t(KEY, { count: 0 });

      // Compared against `_other` directly, since that is what i18next falls back to without `_zero`.
      expect(zero, "zero fell through to the counted sentence")
        .not.toBe(i18n.t(`${KEY}_other`, { count: 0 }));
      expect(zero).not.toMatch(/\b0\b|０/);
      expect(zero, "the sentence still points at people who do not exist").not.toMatch(/その人たち|they|them/i);
      expect(zero, "nobody is being signed out, so the sentence must not say so")
        .not.toMatch(/サインアウト|signed out/i);
      expect(zero.length, "zero has a sentence of its own").toBeGreaterThan(4);
    });

    it(`still carries the number for one and many in ${lng}`, async () => {
      await i18n.changeLanguage(lng);
      const one = i18n.t(KEY, { count: 1 });
      const many = i18n.t(KEY, { count: 7 });
      expect(one, "the count vanished at 1").toMatch(/1|一|One|one/);
      expect(many).toMatch(/7/);
      expect(many, "the sign-out is what the question is about").toMatch(/サインアウト|signed out/i);
      expect(one).not.toBe(i18n.t(KEY, { count: 0 }));
    });
  }
});
