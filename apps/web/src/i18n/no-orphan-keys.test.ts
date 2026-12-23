import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { LANGS } from "./index";
const LOCALES = resolve(import.meta.dirname, "locales");

/** Every leaf key in a locale file, dotted. */
function leaves(obj: unknown, prefix = ""): string[] {
  if (typeof obj !== "object" || obj === null) return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    leaves(v, prefix ? `${prefix}.${k}` : k));
}

const read = (lang: string) => JSON.parse(readFileSync(resolve(LOCALES, `${lang}.json`), "utf8")) as unknown;

describe("no locale key without a reader", () => {
  const en = leaves(read("en"));

  // Covers every language in LANGS, compared against en as the source language.
  it.each(LANGS.filter((l) => l !== "en"))("%s describes the same product as en", (lang) => {
    // CLDR plural suffixes are stripped because languages have different plural forms. `_zero` is
    // kept: it is i18next's opt-in special case for count 0, a content choice every locale must match.
    const stem = (k: string) => k.replace(/_(?:one|two|few|many|other)$/, "");
    const mine = new Set(leaves(read(lang)).map(stem));
    const theirs = new Set(en.map(stem));
    const missing = [...theirs].filter((k) => !mine.has(k)).sort();
    const extra = [...mine].filter((k) => !theirs.has(k)).sort();
    expect(missing, `${lang} is missing keys en has:\n${missing.join("\n")}`).toEqual([]);
    expect(extra, `${lang} has keys en does not:\n${extra.join("\n")}`).toEqual([]);
  });

  it("the parity check covers every registered language", () => {
    // A file missing from LANGS is unreachable, and a LANGS entry without a file crashes the app.
    const files = readdirSync(LOCALES).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();
    expect(files, "the locale files and the LANGS registry must be the same set").toEqual([...LANGS].sort());
  });
});
