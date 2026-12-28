// A counted noun is a real plural form, never "(s)".
import { describe, expect, it } from "vitest";
import i18next from "i18next";
import { LANGS } from "./index";
import en from "./locales/en.json";

const load = async (lang: string) => (await import(`./locales/${lang}.json`)).default as Record<string, unknown>;

// "(s)" and its cousins beside a number. "http(s)" and the gendered "(e)" of one person are not plurals.
const HEDGE = /\{\{\w+\}\}[^.。]*?(\p{L}\((s|es|en|n|e|r|ken|ões)\)|\p{L}\('s\)|\p{L}\/[ei]\b)/u;

function strings(tree: unknown, prefix = ""): [string, string][] {
  return Object.entries(tree as Record<string, unknown>).flatMap(([k, v]) =>
    typeof v === "string" ? [[prefix + k, v] as [string, string]] : strings(v, `${prefix}${k}.`));
}

describe("plural forms", () => {
  it.each(LANGS.map((l) => [l]))("%s has no hedged plural", async (lang) => {
    expect(strings(await load(lang)).filter(([, v]) => HEDGE.test(v))).toEqual([]);
  });

  it("counts one and several correctly", async () => {
    const i18n = i18next.createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
    expect(i18n.t("permissions.privateConfirmBody", { count: 1 })).toContain("1 active share link for");
    expect(i18n.t("permissions.privateConfirmBody", { count: 2 })).toContain("2 active share links for");
    expect(i18n.t("spaceTrash.withDescendants", { count: 1 })).toBe("+ 1 sub-page");
  });
});
