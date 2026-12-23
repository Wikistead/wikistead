// Grant dispatch for the merged role picker ({user, group} x {built-in, custom role}), the mapping
// picker, and folding grants into one row per principal.
import { describe, it, expect } from "vitest";
import { resolveGrantDispatch } from "./grant-dispatch";
import { resolveMappingDispatch } from "./grant-dispatch";
import { foldGrantsByPrincipal, revokeCapsForRow } from "./grant-dispatch";

const MEMBER = { grantee: "user:alice" };

describe("resolveGrantDispatch", () => {
  // Can edit is granted as the edit + comment bundle. Other built-ins are single grants.
  it("sends a composite grant with the bundle for user + Can edit", () => {
    expect(resolveGrantDispatch({ pick: "builtin:edit", mode: "user", picked: MEMBER, groupName: "" }))
      .toEqual({ path: "grant-composite", capabilities: ["edit", "comment"], target: { kind: "user", principal: "user:alice" } });
  });

  it("sends a single grant for user + another built-in", () => {
    expect(resolveGrantDispatch({ pick: "builtin:view", mode: "user", picked: MEMBER, groupName: "" }))
      .toEqual({ path: "grant", capability: "view", target: { kind: "user", principal: "user:alice" } });
  });

  it("sends an assignment with the role id for user + custom role", () => {
    expect(resolveGrantDispatch({ pick: "role:r-1", mode: "user", picked: MEMBER, groupName: "" }))
      .toEqual({ path: "assign", roleId: "r-1", target: { kind: "user", principal: "user:alice" } });
  });

  it("grants by group name with no principal for group + built-in", () => {
    const a = resolveGrantDispatch({ pick: "builtin:view", mode: "group", picked: null, groupName: "writers" });
    expect(a).toEqual({ path: "grant", capability: "view", target: { kind: "group", groupName: "writers" } });
    expect(JSON.stringify(a)).not.toContain("group:");
  });

  it("assigns by group name for group + custom role", () => {
    const a = resolveGrantDispatch({ pick: "role:r-2", mode: "group", picked: null, groupName: "site ops" });
    expect(a).toEqual({ path: "assign", roleId: "r-2", target: { kind: "group", groupName: "site ops" } });
    expect(JSON.stringify(a)).not.toContain("#member");
  });

  it("resolves incomplete input to none", () => {
    for (const args of [
      { pick: "builtin:view", mode: "user" as const, picked: null, groupName: "" },
      { pick: "builtin:view", mode: "group" as const, picked: MEMBER, groupName: "" }, // group mode ignores picked
      { pick: "role:", mode: "user" as const, picked: MEMBER, groupName: "" },
      { pick: "builtin:", mode: "user" as const, picked: MEMBER, groupName: "" },
      { pick: "something-else", mode: "user" as const, picked: MEMBER, groupName: "" },
    ]) {
      expect(resolveGrantDispatch(args), JSON.stringify(args)).toEqual({ path: "none" });
    }
  });

  it("passes the member principal through unchanged", () => {
    const a = resolveGrantDispatch({ pick: "builtin:view", mode: "user", picked: { grantee: "user:weird sub with spaces" }, groupName: "" });
    expect(a).toMatchObject({ target: { principal: "user:weird sub with spaces" } });
  });
});

describe("resolveMappingDispatch", () => {
  it("dispatches builtin and role picks by prefix", () => {
    expect(resolveMappingDispatch("builtin:edit")).toEqual({ kind: "builtin", builtinCapability: "edit" });
    expect(resolveMappingDispatch("role:abc-123")).toEqual({ kind: "role", roleId: "abc-123" });
  });
  it("returns none for empty, prefix-only or unrecognised values", () => {
    for (const v of ["", "builtin:", "role:", "someid", "BUILTIN:edit"]) {
      expect(resolveMappingDispatch(v), v).toEqual({ kind: "none" });
    }
  });
});

// The server lists one row per capability, and the screen shows one row per principal.
describe("foldGrantsByPrincipal / revokeCapsForRow", () => {
  const g = (grantee: string, capability: string) => ({ grantee, capability });
  const folded = (rows: { grantee: string; capability: string }[]) =>
    Object.fromEntries(foldGrantsByPrincipal(rows).map((f) => [f.row.grantee, f]));

  it("gives each principal exactly one row, whatever they hold", () => {
    const rows = [
      g("user:owner", "manage"), g("user:owner", "view"),
      g("user:pair", "edit"), g("user:pair", "comment"),
      g("user:viewer", "view"),
    ];
    const out = foldGrantsByPrincipal(rows);
    expect(out.length, "one row per principal").toBe(3);
    expect(new Set(out.map((f) => f.row.grantee)).size, "no duplicate principals").toBe(3);
  });

  it("shows the strongest capability held", () => {
    // A space owner has both `manage` and an explicit `view` grant.
    const f = folded([g("user:owner", "view"), g("user:owner", "manage")]);
    expect(f["user:owner"]!.row.capability).toBe("manage");
  });

  it("does not depend on the order of the grants", () => {
    const a = folded([g("g:1#member", "comment"), g("g:1#member", "view"), g("g:1#member", "edit")]);
    const b = folded([g("g:1#member", "edit"), g("g:1#member", "comment"), g("g:1#member", "view")]);
    expect(a["g:1#member"]!.row.capability).toBe("edit");
    expect(b["g:1#member"]!.row.capability).toBe("edit");
  });

  it("revokes every capability folded into a row", () => {
    const f = folded([g("user:pair", "edit"), g("user:pair", "comment")]);
    expect(new Set(f["user:pair"]!.foldedCaps)).toEqual(new Set(["edit", "comment"]));
    expect(revokeCapsForRow({ capability: "edit", foldedCaps: ["edit", "comment"] })).toEqual(["edit", "comment"]);
    expect(revokeCapsForRow({ capability: "comment" })).toEqual(["comment"]);
  });

  it("ranks an unknown capability below the known ones", () => {
    const f = folded([g("user:x", "manage"), g("user:x", "whatever-comes-next")]);
    expect(f["user:x"]!.row.capability).toBe("manage");
  });
});
