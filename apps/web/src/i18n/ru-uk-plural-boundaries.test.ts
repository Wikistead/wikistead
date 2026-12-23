// ru and uk use four plural categories (one/few/many/other). Checks rendered strings at the category
// boundaries, including 21, which is "one" (n%10==1 && n%100!=11) like 1.
import { describe, it, expect, beforeAll } from "vitest";
import i18next, { type i18n as I18n } from "i18next";
import ru from "./locales/ru.json";
import uk from "./locales/uk.json";

let i18n: I18n;

beforeAll(async () => {
  i18n = i18next.createInstance();
  await i18n.init({
    resources: { ru: { translation: ru }, uk: { translation: uk } },
    lng: "ru",
    fallbackLng: "ru",
    interpolation: { escapeValue: false },
  });
});

describe("ru/uk resolve all four CLDR plural categories", () => {
  for (const lng of ["ru", "uk"] as const) {
    it(`gives members.groupRolesMark distinct one/few/many in ${lng}, with 21 in 1's category`, async () => {
      await i18n.changeLanguage(lng);
      const at = (count: number) => i18n.t("members.groupRolesMark", { count });
      // compare the grammatical shape, not the literal string, because "1" and "21" differ in the digits alone
      const shape = (s: string) => s.replace(/\d+/g, "#");
      const one = shape(at(1));
      const few = shape(at(2));
      const many = shape(at(5));
      const twentyOne = shape(at(21));
      // three different forms. With only _one/_other, 2 and 5 would render the same
      expect(new Set([one, few, many]).size, `${lng}: one/few/many collapsed to the same shape`).toBe(3);
      // and 21 is "one" again (n%10==1, n%100!=11)
      expect(twentyOne, `${lng}: count=21 did not resolve to the same category as count=1`).toBe(one);
      expect(twentyOne).not.toBe(many);
    });

    it(`lets stanceConfirmSweep's _zero override the CLDR "many" form at 0 in ${lng}`, async () => {
      await i18n.changeLanguage(lng);
      const zero = i18n.t("adminAuth.stanceConfirmSweep", { count: 0 });
      const many = i18n.t("adminAuth.stanceConfirmSweep", { count: 5 });
      // i18next's `_zero` special case takes count=0 before the CLDR "many" rule applies.
      expect(zero, `${lng}: count=0 fell through to the "many" sentence instead of the explicit _zero one`)
        .not.toBe(many);
    });

    it(`renders distinct noun endings for import.pagesCreated few/many in ${lng}`, async () => {
      await i18n.changeLanguage(lng);
      const shape = (s: string) => s.replace(/\d+/g, "#");
      const few = shape(i18n.t("import.pagesCreated", { count: 3 }));
      const many = shape(i18n.t("import.pagesCreated", { count: 12 }));
      expect(few, `${lng}: few(3) and many(12) rendered the same grammatical shape`).not.toBe(many);
    });
  }
});
