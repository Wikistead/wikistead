import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LANGS, type Lang } from "./index";

// A string that interpolates `{{interval}}` ("month"/"year") must not also hard-code a period word,
// e.g. "変更後の月額: ¥72,000 / 年" on an annual plan. Checked for every such string in every locale.
type Tree = { [k: string]: string | Tree };

const LOCALES_DIR = resolve(import.meta.dirname, "locales");

const readLocale = (lang: Lang): Tree =>
  JSON.parse(readFileSync(resolve(LOCALES_DIR, `${lang}.json`), "utf8")) as Tree;

const flatten = (tree: Tree, prefix = ""): [string, string][] =>
  Object.entries(tree).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    return typeof v === "string" ? [[key, v] as [string, string]] : flatten(v, key);
  });

// Every string in the locale file that interpolates `{{interval}}`.
const intervalBearingEntries = (tree: Tree): [string, string][] =>
  flatten(tree).filter(([, v]) => v.includes("{{interval}}"));

// Per-language words for "month"/"year", including adjective forms such as "annual", which the
// interval values alone would not cover.
const PERIOD_WORDS: Record<Lang, string[]> = {
  en: ["month", "months", "monthly", "year", "years", "yearly", "annual", "annually"],
  ja: ["月", "月額", "月間", "月次", "年", "年額", "年間", "年次"],
  de: ["Monat", "monatlich", "Monatlich", "Jahr", "jährlich", "Jährlich"],
  fr: ["mois", "mensuel", "mensuelle", "an", "année", "annuel", "annuelle"],
  es: ["mes", "mensual", "año", "anual"],
  it: ["mese", "mensile", "anno", "annuale"],
  nl: ["maand", "maandelijks", "jaar", "jaarlijks"],
  "pt-BR": ["mês", "mensal", "ano", "anual"],
  ru: ["месяц", "месячный", "ежемесячно", "год", "годовой", "ежегодно"],
  uk: ["місяць", "місячний", "щомісяця", "рік", "річний", "щорічно"],
  "zh-Hans": ["月", "月度", "月费", "年", "年度", "年费"],
  ko: ["월", "월간", "월별", "년", "연간", "연도"],
};

// Space-delimited languages match whole words only (French "an" must not match "changement").
// CJK and Hangul use substring matching, since particles attach without spaces.
const WORD_BOUNDARY_LANGS = new Set<Lang>(["en", "de", "fr", "es", "it", "nl", "pt-BR", "ru", "uk"]);

const isWordChar = (ch: string | undefined): boolean => !!ch && /[\p{L}\p{N}_]/u.test(ch);

function containsWholeWord(haystack: string, word: string): boolean {
  let idx = 0;
  for (;;) {
    idx = haystack.indexOf(word, idx);
    if (idx === -1) return false;
    const before = haystack[idx - 1];
    const after = haystack[idx + word.length];
    if (!isWordChar(before) && !isWordChar(after)) return true;
    idx += 1;
  }
}

function containsPeriodWord(lang: Lang, value: string): string | undefined {
  const useWordBoundary = WORD_BOUNDARY_LANGS.has(lang);
  return PERIOD_WORDS[lang].find((word) =>
    useWordBoundary ? containsWholeWord(value, word) : value.includes(word),
  );
}

describe("strings with {{interval}} do not hard-code a period", () => {
  it.each(LANGS)("names no fixed period next to {{interval}} in any %s billing string", (lang) => {
    const tree = readLocale(lang);
    const offenders = intervalBearingEntries(tree)
      .map(([key, value]) => [key, value, containsPeriodWord(lang, value)] as const)
      .filter(([, , word]) => word !== undefined)
      .map(([key, value, word]) => `${key}: "${value}" (hard-codes "${word}")`);
    expect(offenders, "the interval placeholder already carries the period; drop the extra word").toEqual([]);
  });

  it("finds interval strings to check", () => {
    const total = LANGS.reduce((sum, lang) => sum + intervalBearingEntries(readLocale(lang)).length, 0);
    expect(total, "interval-bearing strings found across all 12 locales").toBeGreaterThanOrEqual(LANGS.length);
  });

  it("detects a period word next to {{interval}}", () => {
    // A label that hard-codes "monthly" next to the interval.
    const buggy = "変更後の月額: {{amount}} / {{interval}}";
    expect(containsPeriodWord("ja", buggy)).toBe("月");
    // and not on the period-neutral string
    const fixed = "変更後の請求額: {{amount}} / {{interval}}";
    expect(containsPeriodWord("ja", fixed)).toBeUndefined();
  });

  it("does not match a short period word inside another word", () => {
    // "an" is French for "year", but must not match inside an unrelated word like "changement".
    expect(containsWholeWord("le changement de plan", "an")).toBe(false);
    expect(containsWholeWord("Nouveau total pour un an", "an")).toBe(true);
  });
});
