// A principal whose name cannot be resolved is never shown as a raw id.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { memberLabel, shortPrincipalId } from "./principal-label";

const SRC = resolve(import.meta.dirname, "..");

describe("unresolvable people are labelled unnamed, not by hash", () => {
  it("the label says the name is unknown and keeps a short id", () => {
    const long = "89e72bb9f2d5effccbf6fe2784f01fe06057f960f06ccb109ef4a0cdef17791c";
    expect(memberLabel(long, null, "unknown member")).toBe("unknown member (89e72bb9…)");
    // two orphans must stay distinguishable
    expect(memberLabel(long, null, "x")).not.toBe(memberLabel(`ff${long.slice(2)}`, null, "x"));
  });

  it("a resolved name wins, and a blank one does not", () => {
    expect(memberLabel("abc1234567890", "Ada", "unknown member")).toBe("Ada");
    // a member row with displayName = '' would otherwise render an empty cell
    expect(memberLabel("abc1234567890", "   ", "unknown member")).toBe("unknown member (abc12345…)");
    expect(memberLabel("abc1234567890", undefined, "unknown member")).toBe("unknown member (abc12345…)");
  });

  it("a short id is shown whole", () => {
    expect(shortPrincipalId("dev-user")).toBe("dev-user");
    expect(shortPrincipalId("user:dev-user"), "the prefix is not part of the id").toBe("dev-user");
  });

  it("both locales carry the wording (a missing key renders the key)", () => {
    for (const loc of ["en", "ja"]) {
      const json = JSON.parse(readFileSync(resolve(SRC, "i18n/locales", `${loc}.json`), "utf8"));
      expect(json.spaceMembers.unknownMember, `${loc}: the noun the four surfaces share`).toBeTruthy();
      expect(json.spaceMembers.unknownGroup, `${loc}: and its group counterpart still exists`).toBeTruthy();
    }
  });
});
