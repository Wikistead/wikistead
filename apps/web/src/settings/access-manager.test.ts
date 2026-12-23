// Which presets the space Members picker offers to managers and access managers. The server enforces
// the same rules.
import { describe, it, expect } from "vitest";
import { GRANTABLE_FOR, GRANTABLE } from "./SpaceMembersTab";
import { CAP_NOUN, capNoun, BUILTIN_EFFECTIVE_CAPS } from "./role-nouns";

describe("picker options by caller", () => {
  it("offers managers all four presets and others only non-admin presets", () => {
    // Single-verb roles are custom roles, so the built-in picker never offers them.
    expect(GRANTABLE_FOR(true)).toEqual([...GRANTABLE]);
    expect(GRANTABLE_FOR(false), "no admin-class preset for a non-manager").toEqual(["view", "comment", "edit"]);
    for (const c of GRANTABLE_FOR(false)) {
      expect(["moderate", "manage", "manageAccess", "delete", "share", "settings"], `${c} would be refused`).not.toContain(c);
    }
    for (const caller of [true, false]) {
      for (const c of GRANTABLE_FOR(caller)) {
        expect(["manageAccess", "delete", "share", "settings"],
          `${c} is only available through custom roles`).not.toContain(c);
      }
    }
  });

  it("keeps a noun for manageAccess, which custom roles can still grant", () => {
    expect(CAP_NOUN.manageAccess).toBe("access-manager");
    expect(capNoun("manageAccess")).toBe("access-manager");
    expect(BUILTIN_EFFECTIVE_CAPS.manageAccess, "effective caps entry exists").toBeDefined();
  });
});
