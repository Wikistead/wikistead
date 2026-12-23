// Disclosure rule: an authz loss never shows an upgrade hint. An entitlement loss shows it only to
// owner/admin.
import { describe, it, expect } from "vitest";
import { shouldShowUpgradeAffordance, disclosureKindFromError, versionedCacheKey } from "./upgrade-affordance";

describe("shouldShowUpgradeAffordance", () => {
  it("authz loss never shows the affordance, for any role", () => {
    for (const role of ["owner", "admin", "member", "guest"] as const) {
      expect(shouldShowUpgradeAffordance("authz", role)).toBe(false);
    }
  });

  it("entitlement loss shows the affordance only to owner/admin", () => {
    expect(shouldShowUpgradeAffordance("entitlement", "owner")).toBe(true);
    expect(shouldShowUpgradeAffordance("entitlement", "admin")).toBe(true);
    expect(shouldShowUpgradeAffordance("entitlement", "member")).toBe(false);
    expect(shouldShowUpgradeAffordance("entitlement", "guest")).toBe(false);
  });
});

describe("disclosureKindFromError", () => {
  it("404 is always authz, even with an entitlement marker", () => {
    expect(disclosureKindFromError({ status: 404 })).toBe("authz");
    // reclassifying a 404 as entitlement would reveal that the resource exists
    expect(disclosureKindFromError({ status: 404, code: "api_not_entitled", upgrade: true })).toBe("authz");
  });

  it("treats a 403 as entitlement only with a marker and a bare 403 as authz", () => {
    expect(disclosureKindFromError({ status: 403, upgrade: true })).toBe("entitlement");
    expect(disclosureKindFromError({ status: 403, code: "api_not_entitled" })).toBe("entitlement");
    expect(disclosureKindFromError({ status: 403, code: "upgrade_required" })).toBe("entitlement");
    expect(disclosureKindFromError({ status: 403 })).toBe("authz"); // plain authorization denial
    expect(disclosureKindFromError({ status: 403, code: "read_only_api_key" })).toBe("authz"); // non-entitlement code
  });

  it("reads statusCode as well as status", () => {
    expect(disclosureKindFromError({ statusCode: 403, upgrade: true })).toBe("entitlement");
    expect(disclosureKindFromError({ statusCode: 404 })).toBe("authz");
  });

  it("a non-denial (network/5xx/undefined) is not a disclosure case", () => {
    expect(disclosureKindFromError({ status: 500 })).toBeNull();
    expect(disclosureKindFromError({})).toBeNull();
  });

  it("an authz 404 never shows an affordance for any role", () => {
    const kind = disclosureKindFromError({ status: 404 });
    for (const role of ["owner", "admin", "member", "guest"] as const) {
      expect(kind && shouldShowUpgradeAffordance(kind, role)).toBe(false);
    }
  });
});

describe("versionedCacheKey (monotonic deny + plan/policy versions)", () => {
  it("is stable for identical inputs", () => {
    expect(versionedCacheKey("embed:x", "user:a", 1, 1)).toBe(versionedCacheKey("embed:x", "user:a", 1, 1));
  });
  it("changes when plan or policy version bumps (no stale hit after downgrade/revocation)", () => {
    const base = versionedCacheKey("embed:x", "user:a", 1, 1);
    expect(versionedCacheKey("embed:x", "user:a", 2, 1)).not.toBe(base); // plan downgrade
    expect(versionedCacheKey("embed:x", "user:a", 1, 2)).not.toBe(base); // policy bump
  });
  it("never collides across principals (no cross-principal cache sharing)", () => {
    expect(versionedCacheKey("embed:x", "user:a", 1, 1)).not.toBe(versionedCacheKey("embed:x", "user:b", 1, 1));
  });
});
