// The passkey minimum sentence interpolates the configured number instead of spelling it out, so it
// is rendered at several values here. The value itself is tested next to `floorFor` on the server.
import { describe, it, expect, beforeAll } from "vitest";
import i18next, { type i18n as I18n } from "i18next";
import en from "./locales/en.json";
import ja from "./locales/ja.json";

const KEY = "adminAuth.passkeyFloorUnmet";
let i18n: I18n;

beforeAll(async () => {
  // The app's own i18n configuration (`./index.ts`) without the React binding.
  i18n = i18next.createInstance();
  await i18n.init({
    resources: { en: { translation: en }, ja: { translation: ja } },
    lng: "en",
    fallbackLng: "en",
    interpolation: { escapeValue: false },
  });
});

describe("the passkey minimum sentence follows the constant", () => {
  for (const lng of ["en", "ja"] as const) {
    it(`shows the number it is given in ${lng}`, async () => {
      await i18n.changeLanguage(lng);
      for (const count of [2, 3, 5]) {
        const said = i18n.t(KEY, { count });
        expect(said, `the sentence does not carry the floor it was given (${count})`)
          .toMatch(new RegExp(`\\b${count}\\b`));
      }
      // Different values produce different sentences.
      const [two, three] = [i18n.t(KEY, { count: 2 }), i18n.t(KEY, { count: 3 })];
      expect(two, "the sentence does not change with the value").not.toBe(three);

      // The sentence must not enumerate a layout that only fits two.
      expect(three, "the sentence still describes a minimum of two")
        .not.toMatch(/one each on two|2 人で 1 つずつ|1 人で 2 つ/);
      expect(two, "the interpolation did not run").not.toContain("{{");
    });
  }

  it("resolves the key the same way when a count is passed", async () => {
    // `count` drives plural resolution, so look the sentence up both ways.
    await i18n.changeLanguage("en");
    expect(i18n.t(KEY, { count: 2 })).toBe(i18n.t(KEY, { count: 2, context: undefined }));
    expect(i18n.t(KEY, { count: 2 }).length, "the key resolved to nothing").toBeGreaterThan(20);
  });
});
