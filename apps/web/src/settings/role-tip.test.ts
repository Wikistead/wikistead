// Role capability lists, and how role-derived vs individually granted access is marked in one list.
// The capability table itself is checked against OpenFGA in the server's role-capability-list test.
import { describe, it, expect } from "vitest";
import { effectiveCaps, BUILTIN_EFFECTIVE_CAPS, capNoun } from "./role-nouns";

describe("Role capability list", () => {
  it("lists the full closure for a built-in role", () => {
    // BUILT_IN_ROLES declares `manager` without `manage` or `moderate`, which both come from model leaves.
    expect(effectiveCaps({ builtinCapability: "manage" })).toContain("manage");
    expect(effectiveCaps({ builtinCapability: "manage" })).toContain("moderate");
    // moderate implies comment, plus the page edit bypass
    expect(effectiveCaps({ builtinCapability: "moderate" })).toEqual(expect.arrayContaining(["comment", "edit"]));
  });

  it("uses a custom role's own capability list", () => {
    expect(effectiveCaps({ roleCapabilities: ["view", "share"] })).toEqual(["view", "share"]);
    // A custom role takes precedence over the built-in lookup.
    expect(effectiveCaps({ builtinCapability: "manage", roleCapabilities: ["view"] })).toEqual(["view"]);
  });

  it("lists an unknown capability as itself rather than nothing", () => {
    // An empty tooltip would read as "this grants nothing". `publish` has no noun of its own.
    expect(effectiveCaps({ builtinCapability: "publish" })).toEqual(["publish"]);
    expect(effectiveCaps({})).toEqual([]);
  });

  it("covers the same built-ins in the nouns and the table", () => {
    expect(Object.keys(BUILTIN_EFFECTIVE_CAPS).sort()).toEqual(["comment", "delete", "edit", "manage", "manageAccess", "moderate", "settings", "share", "view"].sort());
    for (const key of Object.keys(BUILTIN_EFFECTIVE_CAPS)) expect(capNoun(key)).not.toBe(key);
  });
});
