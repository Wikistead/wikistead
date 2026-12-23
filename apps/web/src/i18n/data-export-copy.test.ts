// The "Download my data" copy exists in every locale file, keeps its interpolation, and is translated.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DIR = resolve(import.meta.dirname, "locales");
const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
const load = (f: string) => JSON.parse(readFileSync(join(DIR, f), "utf8")) as { dataExport?: Record<string, string> };
const en = load("en.json").dataExport!;

describe("dataExport copy", () => {
  it("has a locale file for each of the twelve app languages", () => {
    expect(files.length, "locale files").toBe(12);
    expect(Object.keys(en).length).toBeGreaterThan(10);
  });

  for (const f of files) {
    it(`${f} has every key, the {{date}} placeholder, and its own words`, () => {
      const block = load(f).dataExport;
      expect(block, `${f} has a dataExport block`).toBeDefined();
      expect(Object.keys(block!).sort()).toEqual(Object.keys(en).sort());
      for (const [k, v] of Object.entries(block!)) {
        expect(v.trim().length, `${f} ${k} is not empty`).toBeGreaterThan(0);
        expect(v.includes("{{date}}"), `${f} ${k} placeholder`).toBe(en[k]!.includes("{{date}}"));
        if (f !== "en.json") expect(v, `${f} ${k} is translated`).not.toBe(en[k]);
      }
    });
  }
});
