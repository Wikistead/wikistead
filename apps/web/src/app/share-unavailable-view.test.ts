// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectTranslatedToJapanese } from "../test/translated";

describe("share route transient failures", () => {
  it("has distinct en and ja strings", () => {
    const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8")) as Record<string, Record<string, string>>;
    const ja = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/ja.json"), "utf8")) as Record<string, Record<string, string>>;
    expectTranslatedToJapanese(["share.unavailable", "share.unavailableRetry"]);
    // The message tells the user the link itself is fine.
    expect(en.share!.unavailable).toMatch(/link is fine/i);
    expect(ja.share!.unavailable).toContain("リンク自体は有効");
  });
});
