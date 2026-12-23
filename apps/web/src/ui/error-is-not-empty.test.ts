// A list that could not be fetched is not an empty list. react-query's `isLoading` goes false when a
// request settles either way, and `data` stays undefined on failure, so
// `!isLoading && (data?.length ?? 0) === 0` would render the empty state for a failed fetch.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectTranslatedToJapanese } from "../test/translated";

const SRC_ROOT = resolve(import.meta.dirname, "..");

describe("a failed fetch is not an empty list", () => {
  it("says it in both locales, and the Japanese is not the English", () => {
    expectTranslatedToJapanese(["common.loadFailed", "common.loadRetry"]);
  });

  it("names no resource, so it cannot leak the existence of one", () => {
    const en = JSON.parse(readFileSync(resolve(SRC_ROOT, "i18n/locales/en.json"), "utf8")) as Record<string, Record<string, string>>;
    for (const word of ["page", "space", "link", "member", "permission"]) {
      expect(en.common!.loadFailed.toLowerCase(), `the sentence must not name a ${word}`).not.toContain(word);
    }
  });

  // A literal translation of an English second sentence becomes a Japanese double negative that only
  // restates the first sentence. The phrase is quoted in the assertions below.
  it("the Japanese avoids a double negative that restates the first sentence", () => {
    const ja = JSON.parse(readFileSync(resolve(SRC_ROOT, "i18n/locales/ja.json"), "utf8")) as Record<string, Record<string, string>>;
    const text = ja.common!.loadFailed;
    expect(text, "no double negative").not.toContain("ないわけではありません");
    expect(text, "no double negative").not.toContain("無いわけではありません");
  });
});
