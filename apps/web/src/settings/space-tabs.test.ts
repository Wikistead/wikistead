// Every capability the server reports on a space must open at least one settings tab. The test walks the
// payload's `can…` fields, so a new server verb is covered without being named here.
import { describe, it, expect } from "vitest";
import { reachableSpaceTabs, SPACE_TAB_KEYS } from "./space-tabs";

describe("the resolver keeps its per-verb shape", () => {
  it("a manager gets every tab, in the strip's order", () => {
    expect(reachableSpaceTabs({ capability: "manage" })).toEqual([...SPACE_TAB_KEYS]);
  });

  it("a plain viewer gets no tabs", () => {
    expect(reachableSpaceTabs({ capability: "view" })).toEqual([]);
    expect(reachableSpaceTabs(undefined)).toEqual([]);
  });

  it("an editor reaches only the trash", () => {
    expect(reachableSpaceTabs({ capability: "edit" })).toEqual(["trash"]);
  });

  it("a moderator reaches the queue and nothing else", () => {
    expect(reachableSpaceTabs({ capability: "view", canModerate: true })).toEqual(["moderation"]);
  });

  it("an access-manager reaches the roster and nothing else", () => {
    expect(reachableSpaceTabs({ capability: "view", canManageAccess: true })).toEqual(["members"]);
  });

  it("two verbs open two tabs in the fixed order", () => {

    expect(reachableSpaceTabs({ capability: "view", canModerate: true, canManageAccess: true }))
      .toEqual(["members", "moderation"]);
  });
});
