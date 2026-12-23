// A deployment can rename the product, so user-visible text interpolates the name instead of
// writing it. Scans the locale bundles.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import en from "./locales/en.json";
import ja from "./locales/ja.json";

type Tree = { [k: string]: string | Tree };
const flatten = (tree: Tree, prefix = ""): [string, string][] =>
  Object.entries(tree).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    return typeof v === "string" ? [[key, v] as [string, string]] : flatten(v, key);
  });

/** Locale keys allowed to contain the name, e.g. a typeface name. Currently none. */
const FONT_KEYS: string[] = [];

// Locale strings are matched in any case ("WikiStead" is still the name) and in every locale bundle, not only
// en/ja.
const NAME_ANY_CASE = /wikistead/i;
const LOCALES = Object.fromEntries(
  readdirSync(resolve(import.meta.dirname, "locales"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => [f.replace(/\.json$/, ""), JSON.parse(readFileSync(resolve(import.meta.dirname, "locales", f), "utf8")) as Tree]),
);

describe("the product name comes from the deployment, not from the source", () => {
  it("has a bundle for each of the twelve app languages", () => {
    expect(Object.keys(LOCALES).length, "locale bundles").toBeGreaterThanOrEqual(12);
  });
  for (const [locale, dict] of Object.entries(LOCALES)) {
    it(`writes the product name in no ${locale} UI string`, () => {
      const offenders = flatten(dict as Tree)
        .filter(([k, v]) => NAME_ANY_CASE.test(v) && !FONT_KEYS.includes(k))
        .map(([k, v]) => `${k} = ${v}`);
      expect(offenders, "interpolate {{product}} instead").toEqual([]);
    });
  }

  it("uses the placeholder in the interpolated strings", () => {
    for (const dict of [en, ja] as Tree[]) {
      const flat = Object.fromEntries(flatten(dict));
      for (const key of ["auth.signInTitle", "publicReader.poweredBy", "import.invalid", "account.notifications.languageHint"]) {
        expect(flat[key], `${key} interpolates the product name`).toContain("{{product}}");
      }
    }
  });
});
