// The account menu's "What's new" entry opens the release notes on the docs site.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { releaseNotesUrl, DOCS_ORIGIN } from "./product-name";
const LOCALES = resolve(import.meta.dirname, "../i18n/locales");

describe("What's new links to the release notes", () => {
  it("uses the ja docs for Japanese and English otherwise", () => {
    expect(releaseNotesUrl("ja")).toBe(`${DOCS_ORIGIN}/ja/releases/`);
    expect(releaseNotesUrl("en")).toBe(`${DOCS_ORIGIN}/releases/`);
    // The docs site only has en and ja.
    expect(releaseNotesUrl("de")).toBe(`${DOCS_ORIGIN}/releases/`);
    expect(releaseNotesUrl(undefined)).toBe(`${DOCS_ORIGIN}/releases/`);
  });

  it("every locale has a non-empty label for it", () => {
    const files = readdirSync(LOCALES).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(12);
    for (const f of files) {
      const label = JSON.parse(readFileSync(resolve(LOCALES, f), "utf8")).userMenu?.whatsNew;
      expect(typeof label === "string" && label.trim() !== "", `${f} userMenu.whatsNew`).toBe(true);
    }
    expect(JSON.parse(readFileSync(resolve(LOCALES, "ja.json"), "utf8")).userMenu.whatsNew).toBe("新機能");
  });
});
