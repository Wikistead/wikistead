// Role surfaces show the capability table for their scope, share one closure, and explain a role
// before it is picked. The server suite checks the tables against OpenFGA.
import { describe, it, expect } from "vitest";
import { BUILTIN_EFFECTIVE_CAPS, PAGE_GRANT_CAPS, TENANT_TIER_CAPS, tenantTierCaps, closureOf, effectiveCaps,} from "./role-nouns";
import { roleOptions } from "./tenant-role-rows";
import { withRoleTips } from "./role-option-tips";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("page grant capabilities", () => {
  it("keeps the page and space tables distinct for edit and manage", () => {
    expect(BUILTIN_EFFECTIVE_CAPS.edit, "the editor role includes comment").toContain("comment");
    expect(PAGE_GRANT_CAPS.edit, "a page edit grant does not include comment").not.toContain("comment");
    expect(BUILTIN_EFFECTIVE_CAPS.manage).toContain("moderate");
    expect(PAGE_GRANT_CAPS.manage, "a page manage grant does not include moderate").not.toContain("moderate");
  });

  it("does not claim comment for a page edit grant", () => {
    expect(effectiveCaps({ builtinCapability: "edit", scope: "page" })).not.toContain("comment");
    expect(effectiveCaps({ builtinCapability: "edit" }), "the space role includes comment").toContain("comment");
  });
});

describe("shared closure", () => {
  it("shows a custom role the same in the tooltip and the role editor", () => {
    const viaTooltip = effectiveCaps({ roleCapabilities: ["moderate"] });
    expect(viaTooltip).toEqual(closureOf(["moderate"]));
    expect(viaTooltip, "uses the closure").toContain("comment");
  });

  it("selects the table by scope for custom roles", () => {
    expect(effectiveCaps({ roleCapabilities: ["edit"], scope: "page" })).not.toContain("comment");
    expect(effectiveCaps({ roleCapabilities: ["edit"] })).toContain("comment");
  });
});

describe("role pickers", () => {
  it("gives every tenant role option a capability tip", () => {
    // Tier labels are bare strings the source scan above cannot recognise, so run the real builder.
    const custom = [
      { id: "r1", name: "bbb", scope: "tenant", capabilities: ["issueApiKeys"] },
      { id: "r2", name: "space-only", scope: "resource", capabilities: ["view"] },
    ];
    const options = roleOptions(custom, tenantTierCaps({ createSpaces: true, issueApiKeys: false }), (k) => k);
    expect(options.length, "builder returned options").toBeGreaterThan(2);
    // An empty capability list is valid (all member switches off). Only a missing one is invalid.
    const bare = options.filter((o) => o.roleCapabilities === undefined).map((o) => o.label);
    expect(bare, "options without capabilities").toEqual([]);
    const withoutHint = withRoleTips(options, "tenant").filter((o) => !o.hint).map((o) => o.label);
    expect(withoutHint, "options without a hint").toEqual([]);
    const adminOption = options.find((o) => o.value === "tier:admin")!;
    expect(adminOption.roleCapabilities).toEqual(TENANT_TIER_CAPS.admin);
  });

  it("has a label for every capability in both locales", () => {
    // A missing key falls back to the raw wire value on screen.
    const named = new Set<string>();
    for (const t of [BUILTIN_EFFECTIVE_CAPS, PAGE_GRANT_CAPS]) for (const caps of Object.values(t)) for (const c of caps) named.add(c);
    for (const loc of [en, ja] as unknown as Array<{ adminRoles: { cap: Record<string, string> } }>) {
      for (const c of named) expect(loc.adminRoles.cap[c], `adminRoles.cap.${c}`).toBeTruthy();
    }
  });
});
