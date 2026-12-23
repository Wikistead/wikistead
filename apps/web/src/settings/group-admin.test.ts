// Roles conferred by groups in the tenant member table: every conferred role (built-in or custom) is
// reported on the member's row by mechanism (no name), and the last-admin refusals have
// distinct, translated messages.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  groupConferredRoles, buildUnifiedRows, groupRoleValue,
  type TenantAssignment, type RowMember, type GroupRoleRow,
} from "./tenant-role-rows";

const asg = (over: Partial<TenantAssignment>): TenantAssignment => ({
  id: "a1", roleId: null, roleName: "admin", principal: "group:abc#member", ...over,
});

describe("what a group confers is reported by mechanism, for every role", () => {
  it("reports a custom role named admin as the custom role, and the tier as the tier", () => {
    const custom = asg({ id: "c1", roleId: "r9", roleName: "admin", groupName: "Pretenders" });
    const tier = asg({ id: "t1", builtin: "admin", groupName: "Ops" });
    expect(groupConferredRoles([custom])).toEqual([{ role: "admin", group: "Pretenders" }]);
    expect(groupConferredRoles([custom, tier])[1]).toEqual({ role: "admin", group: "Ops", builtin: "admin" });
  });

  it("reports custom tenant roles on a group, not only admin", () => {
    const custom = asg({ id: "c2", roleId: "r-bbb", roleName: "bbb", groupName: "Writers" });
    expect(groupConferredRoles([custom]), "not only admin").toEqual([{ role: "bbb", group: "Writers" }]);
    // With role definitions, the capabilities are included.
    expect(groupConferredRoles([custom], [{ id: "r-bbb", name: "bbb", scope: "tenant", capabilities: ["createSpaces"] }]))
      .toEqual([{ role: "bbb", group: "Writers", capabilities: ["createSpaces"] }]);
  });

  it("ignores user principals", () => {
    expect(groupConferredRoles([asg({ principal: "user:someone", builtin: "admin", groupName: "Ops" })])).toEqual([]);
  });

  it("lists one entry per (role, group) a member's groups confer, and none otherwise", () => {
    const members: RowMember[] = [
      { sub: "in-ops", displayName: "In Ops", email: null, role: "member", groups: ["Ops", "Docs"] },
      { sub: "row-admin", displayName: "Row Admin", email: null, role: "admin", groups: [] },
      { sub: "both", displayName: "Both", email: null, role: "admin", groups: ["Ops"] },
      { sub: "outside", displayName: "Outside", email: null, role: "member", groups: null },
    ];
    const conferred = groupConferredRoles([
      asg({ id: "t1", builtin: "admin", groupName: "Ops" }),
      asg({ id: "c3", roleId: "r-doc", roleName: "docs-writer", groupName: "Docs" }),
    ]);
    const rows = buildUnifiedRows(members, [], new Set(), conferred);
    const via = Object.fromEntries(rows.filter((r) => r.kind === "user").map((r) => [r.sub, r.groupRoles]));
    expect(via["in-ops"], "two groups, two roles").toEqual([
      { role: "admin", group: "Ops", builtin: "admin" },
      { role: "docs-writer", group: "Docs" },
    ]);
    expect(via["both"], "the member's own tier does not hide what the group confers")
      .toEqual([{ role: "admin", group: "Ops", builtin: "admin" }]);
    expect(via["row-admin"], "nothing conferred").toBeUndefined();
    expect(via["outside"], "no groups").toBeUndefined();
  });
});

describe("the group row's control uses mechanism-prefixed values", () => {
  const row = (held: GroupRoleRow["held"]): GroupRoleRow => ({ principal: "group:abc#member", label: "Ops (group)", held });
  it("maps a tier to tier:<name>, a custom role to role:<id>, and nothing to the placeholder", () => {
    expect(groupRoleValue(row([{ assignmentId: "a", roleId: null, roleName: "admin", builtin: "admin", managed: false }]))).toBe("tier:admin");
    expect(groupRoleValue(row([{ assignmentId: "a", roleId: "r9", roleName: "admin", managed: false }]))).toBe("role:r9");
    expect(groupRoleValue(row([]))).toBe("");
    expect(groupRoleValue(undefined)).toBe("");
  });
});

describe("the last-admin 409 is reported with its reason", () => {
  it("both locales have both messages, and they differ", () => {
    for (const loc of ["en", "ja"]) {
      const j = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${loc}.json`), "utf8"));
      const plain = j.members.lastAdmin as string;
      const floor = j.members.lastDirectAdmin as string;
      expect(plain, `${loc}: the ordinary refusal exists`).toBeTruthy();
      expect(floor, `${loc}: the group-aware refusal exists`).toBeTruthy();
      expect(floor, `${loc}: the two refusals have different messages`).not.toBe(plain);
      expect(floor, `${loc}: the reason names the IdP risk`).toMatch(/IdP/);
    }
  });
});
