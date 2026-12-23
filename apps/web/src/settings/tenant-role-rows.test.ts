// The member row's role data. The built-in tier is exactly one value (picking admin unpicks member);
// custom roles are a set of assignment rows.
import { describe, it, expect } from "vitest";
import { buildTenantRoleRows, buildGroupRoleRows, filterMembers, roleOptions, currentRoleValue, resolveRoleChoice, BUILT_IN_TIERS, type TenantAssignment, type RowMember } from "./tenant-role-rows";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

// The real bundles, so tests read the displayed words instead of keys.
const lookup = (bundle: unknown) => (k: string): string =>
  (k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], bundle) as string | undefined) ?? k;
const tEn = lookup(en);
const tJa = lookup(ja);

const m = (sub: string, role: "admin" | "member" = "member", name: string | null = null): RowMember =>
  ({ sub, role, displayName: name, email: `${sub}@x.test` });
const a = (id: string, roleId: string, roleName: string, principal: string, extra: Partial<TenantAssignment> = {}): TenantAssignment =>
  ({ id, roleId, roleName, principal, ...extra });
const ROLES = [
  { id: "r1", name: "Space creators", scope: "tenant" },
  { id: "r2", name: "Key issuers", scope: "tenant" },
  { id: "r3", name: "Space editors", scope: "resource" }, // not assignable here
];

describe("the member row carries every tenant role that member holds", () => {
  it("shows the built-in as one value and the custom ones as a set", () => {
    const rows = buildTenantRoleRows(
      [m("alice", "admin"), m("bob")],
      [a("as1", "r1", "Space creators", "user:alice"), a("as2", "r2", "Key issuers", "user:alice")],
      ROLES,
    );
    const alice = rows.find((r) => r.sub === "alice")!;
    expect(alice.builtin, "exactly one, and it is the member column").toBe("admin");
    expect(alice.custom.map((c) => c.roleName).sort()).toEqual(["Key issuers", "Space creators"]);
    expect(rows.find((r) => r.sub === "bob")!.custom, "nobody holds a role by default").toEqual([]);
  });

  it("each custom role keeps its own assignment id for removal", () => {
    // Two roles can grant the same capability, and the server's reference count decides what is removed.
    const rows = buildTenantRoleRows([m("alice")], [
      a("as1", "r1", "Space creators", "user:alice"),
      a("as2", "r2", "Key issuers", "user:alice"),
    ], ROLES);
    expect(rows[0]!.custom.map((c) => c.assignmentId)).toEqual(["as1", "as2"]);
  });

  it("offers only tenant-scope roles the member does not hold", () => {
    const rows = buildTenantRoleRows([m("alice")], [a("as1", "r1", "Space creators", "user:alice")], ROLES);
    expect(rows[0]!.addable.map((r) => r.id), "r1 is held; r3 belongs to a space, not to a person").toEqual(["r2"]);
  });

  it("marks a mapping-owned assignment so the row can hide its ×", () => {
    const rows = buildTenantRoleRows([m("alice")], [a("as1", "r1", "Space creators", "user:alice", { managed: true })], ROLES);
    expect(rows[0]!.custom[0]!.managed, "the mapping owns it").toBe(true);
  });

  // Removing the `user:` guard alone would not fail this, since a group principal key matches no
  // member's sub. Asserted because a group is not a person on this table.
  it("group assignments never appear on a member row", () => {
    const rows = buildTenantRoleRows([m("alice")], [
      a("as1", "r1", "Space creators", "group:abc#member", { groupName: "Engineering" }),
    ], ROLES);
    expect(rows[0]!.custom, "a group is not a person on this table").toEqual([]);
  });
});

describe("groups get their own section, named the way the server named them", () => {
  it("groups one row per group, with the server-resolved name", () => {
    const rows = buildGroupRoleRows([
      a("as1", "r1", "Space creators", "group:abc#member", { groupName: "Engineering" }),
      a("as2", "r2", "Key issuers", "group:abc#member", { groupName: "Engineering" }),
      a("as3", "r1", "Space creators", "user:alice"),
    ], "unknown group", "group");
    expect(rows.length, "one row per group, not per assignment").toBe(1);
    expect(rows[0]!.label).toBe("Engineering (group)");
    expect(rows[0]!.held.map((h) => h.roleName).sort()).toEqual(["Key issuers", "Space creators"]);
  });

  it("an id nobody can name gets the explicit label, never the raw hash, and keeps its removal", () => {
    const rows = buildGroupRoleRows([a("as1", "r1", "Space creators", "group:a13d1861deadbeef#member")], "unknown group", "group");
    expect(rows[0]!.label, "the hash must not reach the screen").toBe("unknown group (group)");
    expect(rows[0]!.label).not.toContain("a13d1861");
    expect(rows[0]!.held[0]!.managed, "still revocable: an orphan is not machine-managed").toBe(false);
  });
});

describe("finding a member is a filter over the table, not a picker inside a form", () => {
  const people = [m("alice", "member", "Alice Adams"), m("bob", "member", "Bob Brown"), m("carol")];

  it("matches name, email or sub, and an empty query keeps everyone", () => {
    expect(filterMembers(people, "").length).toBe(3);
    expect(filterMembers(people, "alice").map((x) => x.sub)).toEqual(["alice"]);
    expect(filterMembers(people, "BOB@X").map((x) => x.sub), "case-insensitive, and email counts").toEqual(["bob"]);
    expect(filterMembers(people, "carol").map((x) => x.sub), "a member with no display name is still findable").toEqual(["carol"]);
    expect(filterMembers(people, "   ").length, "whitespace is not a filter").toBe(3);
  });

  it("does not mutate the list it was given", () => {
    const before = [...people];
    filterMembers(people, "alice");
    expect(people).toEqual(before);
  });
});

// Built-in and custom roles share one picker, and the meaning of a pick is decided here. The server
// keeps one role per tenant principal, so the control shows that role and offers every option.
describe("one control, showing the role the member has", () => {
  const row = buildTenantRoleRows(
    [m("alice", "member")],
    [a("as1", "r1", "Space creators", "user:alice")],
    ROLES,
  )[0]!;

  it("offers every tier and tenant role, including the one held", () => {
    // The control's value is the current role, so held roles must be offered.
    expect(roleOptions(ROLES, undefined, tEn).map((o) => [o.value, o.label])).toEqual([
      ["tier:member", "Member"],
      ["tier:admin", "Admin"],
      ["role:r1", "Space creators"],
      ["role:r2", "Key issuers"],
    ]);
    // Tiers carry their capabilities when the caller supplies them. `member`'s come from the tenant's
    // live defaults.
    const tiers = roleOptions(ROLES, { member: ["createSpaces"], admin: ["manageRoles"] }, tEn)
      .filter((o) => o.value.startsWith("tier:"));
    expect(tiers.length, "there are tiers to check").toBeGreaterThan(0);
    expect(tiers.filter((o) => o.roleCapabilities === undefined), "a tier offered with nothing to reveal").toEqual([]);
  });

  it("shows the custom role when they hold one, and their tier when they do not", () => {
    expect(currentRoleValue(row)).toBe("role:r1");
    const plain = buildTenantRoleRows([m("bob", "admin")], [], ROLES)[0]!;
    expect(currentRoleValue(plain)).toBe("tier:admin");
  });

  it("a row with more than one role still shows one value", () => {
    const two = buildTenantRoleRows(
      [m("carol", "member")],
      [a("as1", "r1", "Space creators", "user:carol"), a("as2", "r2", "Key issuers", "user:carol")],
      ROLES,
    )[0]!;
    expect(currentRoleValue(two), "one value, and choosing anything folds the rest server-side").toBe("role:r1");
  });

  it("resolves a tier pick to a tier change and a role pick to an assignment", () => {
    expect(resolveRoleChoice("tier:admin", row.addable)).toEqual({ kind: "tier", role: "admin" });
    expect(resolveRoleChoice("role:r2", row.addable)).toEqual({ kind: "custom", roleId: "r2" });
  });

  it("rejects values it did not offer (stale id, placeholder, hand-made value)", () => {
    for (const v of ["", "role:r1", "role:nope", "admin", "tier:owner", "role:"]) {
      expect(resolveRoleChoice(v, row.addable).kind, `${v} must not dispatch`).toBe("none");
    }
  });

  it("a custom role named admin is not mistaken for the tier", () => {
    const roles = [...ROLES, { id: "r9", name: "admin", scope: "tenant" }];
    const r = buildTenantRoleRows([m("carol")], [], roles)[0]!;
    // The tier is localized and the custom role keeps its typed name. The value prefix dispatches.
    const opts = roleOptions(roles, undefined, tJa);
    expect(opts.find((o) => o.value === "tier:admin")?.label, "the tier, localized").toBe("管理者");
    expect(opts.find((o) => o.value === "role:r9")?.label, "the custom role, untranslated").toBe("admin");
    expect(resolveRoleChoice("role:r9", roles.filter((x) => x.scope === "tenant"))).toEqual({ kind: "custom", roleId: "r9" });
    void r;
  });
});

// Built-in tiers are localized and custom roles keep their typed names. Every surface goes through
// `roleDisplayName`, so each role has one name per locale. The test mirrors the real list.
describe("built-in tiers are localized, custom roles are not", () => {
  it("the tier list is exported so every surface and this test read the same thing", () => {
    expect([...BUILT_IN_TIERS]).toEqual(["member", "admin"]);
  });

  it("the tiers are named through the shared table", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    for (const loc of ["en", "ja"]) {
      const j = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${loc}.json`), "utf8"));
      expect(j.members.roleMember, `${loc}: no per-screen tier key`).toBeUndefined();
      expect(j.members.roleAdmin, `${loc}`).toBeUndefined();
      expect(j.roleNames.member, `${loc}: the shared name exists`).toBeTruthy();
      expect(j.roleNames.admin, `${loc}`).toBeTruthy();
    }
  });

  it("the picker labels a tier with its localized name in every option list", () => {
    expect(roleOptions(ROLES, undefined, tJa).map((o) => o.label)).toEqual(["メンバー", "管理者", "Space creators", "Key issuers"]);
  });

  it("a custom role's name is never translated, even one spelled like a tier", () => {
    const opts = roleOptions([{ id: "r7", name: "member", scope: "tenant" }], undefined, tJa);
    expect(opts.map((o) => [o.value, o.label])).toEqual([["tier:member", "メンバー"], ["tier:admin", "管理者"], ["role:r7", "member"]]);
  });
});

// A group may hold the tenant tier, so there is no note about its absence and no locale key for one.
describe("the group picker offers the tiers, with no note about their absence", () => {
  it("no locale carries the note key", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    for (const loc of ["en", "ja"]) {
      const j = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${loc}.json`), "utf8"));
      expect(j.adminRoles.groupTiersNote, `${loc}: the orphan key is gone`).toBeUndefined();
    }
  });

  it("a tier pick and a custom pick keep their mechanisms apart on a group", () => {
    // The value prefix keeps mechanisms apart: a custom role named admin resolves to an assignment.
    const opts = roleOptions([{ id: "r9", name: "admin", scope: "tenant" }], undefined, tEn);
    expect(opts.map((o) => [o.value, o.label]).filter(([v]) => v.endsWith("admin") || v === "role:r9")).toEqual([["tier:admin", "Admin"], ["role:r9", "admin"]]);
    expect(resolveRoleChoice("tier:admin", [])).toEqual({ kind: "tier", role: "admin" });
    expect(resolveRoleChoice("role:r9", [{ id: "r9", name: "admin", scope: "tenant" }])).toEqual({ kind: "custom", roleId: "r9" });
  });
});

// A group nobody has signed in with yet keeps its name, marked "not seen yet"; "unknown group" is for
// an id that names nothing.
describe("the group row distinguishes 'not seen yet' from 'unknown'", () => {
  const groupRow = (extra: Partial<TenantAssignment>) =>
    buildGroupRoleRows([a("as1", "r1", "Space creators", "group:abc#member", extra)], "unknown group", "group", "not seen yet")[0]!;

  it("names a group the directory has not produced yet, and says so", () => {
    expect(groupRow({ groupName: "Contractors", groupUnconfirmed: true }).label).toBe("Contractors (group, not seen yet)");
  });

  it("drops the note once the group is confirmed", () => {
    expect(groupRow({ groupName: "Engineering" }).label).toBe("Engineering (group)");
  });

  it("still says 'unknown' when there is no name at all", () => {
    // The id resolves to nothing, a different case with a different next step.
    expect(groupRow({}).label).toBe("unknown group (group)");
  });

  it("without a note the label is unchanged", () => {

    const rows = buildGroupRoleRows([a("as1", "r1", "R", "group:abc#member", { groupName: "X", groupUnconfirmed: true })], "unknown group", "group");
    expect(rows[0]!.label).toBe("X (group)");
  });
});
