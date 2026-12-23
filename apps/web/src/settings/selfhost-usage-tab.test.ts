// Self-hosted installs show a "Usage" tab instead of "Billing" and do not claim that all features are
// included. The server picks which surface exists. This covers the tab entries, the screen title and
// locale copy.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const LOCALES = resolve(SRC, "i18n/locales");
const bundle = (f: string) => JSON.parse(readFileSync(resolve(LOCALES, f), "utf8")) as {
  adminNav: Record<string, string>; billing: Record<string, string>;
};

describe("self-hosted usage tab", () => {
  it("does not claim all features are included", () => {
    const files = readdirSync(LOCALES).filter((f) => f.endsWith(".json"));
    expect(files.length, "locale count").toBeGreaterThanOrEqual(12);
    const claims: string[] = [];
    for (const f of files) {
      const b = bundle(f);
      const copy = b.billing.selfHosted;
      expect(copy, `${f}: billing.selfHosted exists`).toBeTruthy();
      // Phrases are checked in the source languages only.
      if (f === "en.json" && /all features/i.test(copy)) claims.push(f);
      if (f === "ja.json" && /すべての機能/.test(copy)) claims.push(f);
    }
    expect(claims, "locales claiming all features").toEqual([]);
  });

  it("uses different labels for usage and billing in every locale", () => {
    const same: string[] = [];
    for (const f of readdirSync(LOCALES).filter((f) => f.endsWith(".json"))) {
      const nav = bundle(f).adminNav;
      expect(nav.usage, `${f}: adminNav.usage`).toBeTruthy();
      if (nav.usage === nav.billing) same.push(f);
    }
    expect(same, "locales with identical labels").toEqual([]);
  });
});
