// Space member rows the caller may not change render as a badge instead of a role control.
// `revocable` (the row) and `changeable` (the principal) are separate: the space owner's `view` row is
// revocable, but a role control on it would offer to demote the owner.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("Space member roster controls", () => {
  it("has both strings in each locale", () => {
    for (const loc of ["en", "ja"]) {
      const json = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${loc}.json`), "utf8"));
      expect(json.spaceMembers.roleFrozen, `${loc}: roleFrozen`).toBeTruthy();
      expect(json.spaceMembers.ceilingRefused, `${loc}: ceilingRefused`).toContain("{{who}}");
    }
  });
});
