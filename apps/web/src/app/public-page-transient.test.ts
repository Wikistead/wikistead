// @vitest-environment happy-dom
// A 404 must stay "not found", so a hidden page is indistinguishable from a missing one.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectTranslatedToJapanese } from "../test/translated";

describe("public page server errors", () => {
  it("has distinct en and ja strings", () => {
    const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8")) as Record<string, Record<string, string>>;
    const ja = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/ja.json"), "utf8")) as Record<string, Record<string, string>>;
    expectTranslatedToJapanese(["publicPage.unavailable", "publicPage.unavailableRetry"]);
    // The message tells the user the link itself is fine.
    expect(en.publicPage!.unavailable).toMatch(/link is fine/i);
    expect(ja.publicPage!.unavailable).toContain("リンク自体は有効");
    expect(en.publicPage!.notFound).toBe("Page not found");
  });
});
