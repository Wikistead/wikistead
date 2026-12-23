import { describe, it, expect } from "vitest";
import { tenantTierCaps, TENANT_TIER_CAPS } from "./role-nouns";
import { roleOptions } from "./tenant-role-rows";

// Tier options list their capabilities. `member`'s depend on tenant configuration.

describe("tier capabilities", () => {
  it("gives admin the same store-derived list regardless of tenant switches", () => {
    expect(tenantTierCaps(undefined).admin).toEqual(TENANT_TIER_CAPS.admin);
    expect(tenantTierCaps({ createSpaces: false, issueApiKeys: false }).admin).toEqual(TENANT_TIER_CAPS.admin);
  });

  it("member follows the tenant's switches", () => {
    expect(tenantTierCaps({ createSpaces: true, issueApiKeys: false }).member).toEqual(["createSpaces"]);
    expect(tenantTierCaps({ createSpaces: false, issueApiKeys: true }).member).toEqual(["issueApiKeys"]);
    expect(tenantTierCaps({ createSpaces: true, issueApiKeys: true }).member).toEqual(["createSpaces", "issueApiKeys"]);
    // A tenant that switched both off.
    expect(tenantTierCaps({ createSpaces: false, issueApiKeys: false }).member).toEqual([]);
  });

  it("without the defaults, member lists nothing", () => {
    // undefined, not []: "nothing to say" draws no panel, while "grants nothing" would.
    expect(tenantTierCaps(undefined).member).toBeUndefined();
  });

  it("the picker carries those lists onto the options", () => {
    const withCaps = roleOptions([], tenantTierCaps({ createSpaces: true, issueApiKeys: false }), (k) => k);
    expect(withCaps.find((o) => o.value === "tier:admin")?.roleCapabilities).toEqual(TENANT_TIER_CAPS.admin);
    expect(withCaps.find((o) => o.value === "tier:member")?.roleCapabilities).toEqual(["createSpaces"]);

    const bare = roleOptions([], undefined, (k) => k);
    expect(bare.find((o) => o.value === "tier:member")?.roleCapabilities, "no source, no claim").toBeUndefined();
    expect(bare.find((o) => o.value === "tier:admin")?.roleCapabilities, "same for admin when nothing is passed").toBeUndefined();
  });
});
