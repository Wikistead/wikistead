import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("role-replace confirm", () => {
  it("names the current and next role without a footnote", () => {
    for (const loc of ["en", "ja"]) {
      const j = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${loc}.json`), "utf8"));
      const s = j.spaceMembers.replaceConfirm as string;
      expect(s, `${loc}: names the current role and the next one`).toMatch(/\{\{current\}\}[\s\S]*\{\{next\}\}/);
      expect(s, `${loc}: no "one principal one role" footnote`).not.toMatch(/One principal|1 ロール/);
    }
  });
});
