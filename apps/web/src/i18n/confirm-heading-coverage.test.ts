import { describe, it, expect, beforeAll } from "vitest";
import i18next, { type i18n as I18n } from "i18next";
import { CONFIRM_COPY } from "../settings/AdminSignInMethodsSection";
import en from "./locales/en.json";
import ja from "./locales/ja.json";

let i18n: I18n;
beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    resources: { en: { translation: en }, ja: { translation: ja } },
    lng: "en", fallbackLng: "en", interpolation: { escapeValue: false },
  });
});

describe("sign-in methods confirmations", () => {

  it("gives the kind picker its own question in both languages", async () => {
    for (const lng of ["en", "ja"] as const) {
      await i18n.changeLanguage(lng);
      const title = i18n.t(CONFIRM_COPY.kinds!.title);
      const asks = i18n.t(CONFIRM_COPY.kinds!.message);
      expect(title, `${lng}: the picker is still headed as the requirement switch`)
        .not.toBe(i18n.t("adminAuth.secondFactorRequired"));
      expect(title, `${lng}: the heading did not resolve`).not.toMatch(/^adminAuth\./);
      expect(asks, `${lng}: the question did not resolve`).not.toMatch(/^adminAuth\./);
      // The heading is the question without the question mark.
      expect(asks.replace(/[?？]$/, ""), `${lng}: heading "${title}" vs question "${asks}"`)
        .toContain(title.replace(/[?？]$/, "").replace(/する$/, ""));
    }
  });
});
