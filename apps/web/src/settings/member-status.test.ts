import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { memberStatusKeys, memberMenuValues, passwordAction } from "./member-status";

describe("memberStatusKeys", () => {
  it("shows only the IdP mark for an IdP member", () => {
    expect(memberStatusKeys({ identitySource: "oidc", hasPassword: false, deactivatedAt: null })).toEqual(["idp"]);
  });
  it("treats a missing identitySource as IdP", () => {
    expect(memberStatusKeys({})).toEqual(["idp"]);
  });
  it("shows both marks for an IdP member with a password", () => {
    expect(memberStatusKeys({ identitySource: "oidc", hasPassword: true, deactivatedAt: null })).toEqual(["idp", "password"]);
  });
  it("shows a single key mark for a local user", () => {
    expect(memberStatusKeys({ identitySource: "local", hasPassword: true, deactivatedAt: null })).toEqual(["local"]);
  });
  it("adds the deactivated mark alongside the others", () => {
    expect(memberStatusKeys({ identitySource: "oidc", hasPassword: false, deactivatedAt: "2026-08-04T00:00:00Z" })).toEqual(["idp", "deactivated"]);
    expect(memberStatusKeys({ identitySource: "local", hasPassword: true, deactivatedAt: "2026-08-04T00:00:00Z" })).toEqual(["local", "deactivated"]);
  });
});

describe("memberMenuValues", () => {
  it("always offers the password item", () => {
    for (const m of [{ hasPassword: false }, { hasPassword: true }, {}]) {
      expect(memberMenuValues(m), JSON.stringify(m)).toContain("password");
    }
  });

  it("offers password removal only with a password and another way in", () => {
    expect(memberMenuValues({ hasPassword: false, hasAnotherWayIn: true })).not.toContain("passwordRemove");
    expect(memberMenuValues({ hasPassword: true, hasAnotherWayIn: true })).toContain("passwordRemove");
    // The server would refuse with `last_way_in`.
    expect(memberMenuValues({ hasPassword: true, hasAnotherWayIn: false })).not.toContain("passwordRemove");
    // A missing field (older server) counts as false.
    expect(memberMenuValues({ hasPassword: true })).not.toContain("passwordRemove");
  });

  it("decides removal from hasAnotherWayIn, not identitySource", () => {
    expect(memberMenuValues({ hasPassword: true, identitySource: "local", hasAnotherWayIn: true })).toContain("passwordRemove");
    expect(memberMenuValues({ hasPassword: true, identitySource: "oidc", hasAnotherWayIn: false })).not.toContain("passwordRemove");
  });

  it("grants or reissues depending on whether a password exists", () => {
    expect(passwordAction({ hasPassword: false })).toBe("grant");
    expect(passwordAction({})).toBe("grant");
    expect(passwordAction({ hasPassword: true })).toBe("reissue");
  });
});

describe("status strings exist", () => {
  const keys = new Set<string>();
  for (const m of [
    {}, { identitySource: "local" as const, hasPassword: true },
    { hasPassword: true }, { deactivatedAt: "x" },
  ]) for (const k of memberStatusKeys(m)) keys.add(k);
  for (const locale of ["en", "ja"]) {
    it(`${locale} covers all emitted keys`, () => {
      const dict = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${locale}.json`), "utf8"));
      for (const k of keys) {
        expect(dict.members?.status?.[k], `members.status.${k} in ${locale}`).toBeTruthy();
      }
    });
  }
});

describe("the suspension items", () => {
  it("offers suspend for an active member", () => {
    expect(memberMenuValues({ hasPassword: false })).toContain("suspend");
    expect(memberMenuValues({ hasPassword: false })).not.toContain("reactivate");
  });

  it("offers reactivate after an admin suspension", () => {
    const m = { hasPassword: false, deactivatedAt: "2026-01-01T00:00:00Z", deactivationReason: "admin" as const };
    expect(memberMenuValues(m)).toContain("reactivate");
    expect(memberMenuValues(m), "no suspend").not.toContain("suspend");
  });

  it("offers neither after a SCIM removal or plan freeze", () => {
    // These are reversed through the directory or billing. The members screen cannot undo them.
    for (const reason of ["scim", "downgrade_freeze"] as const) {
      const m = { hasPassword: false, deactivatedAt: "2026-01-01T00:00:00Z", deactivationReason: reason };
      expect(memberMenuValues(m), reason).not.toContain("reactivate");
      expect(memberMenuValues(m), reason).not.toContain("suspend");
    }
  });
});

describe("factor reset item", () => {
  // The reset returns 200 even when there is nothing to remove, so it is offered only with a factor.
  it("is offered to a member with a confirmed factor", () => {
    expect(memberMenuValues({ hasPassword: false, hasFactor: true })).toContain("factorReset");
  });

  it("is not offered to a member without one", () => {
    expect(memberMenuValues({ hasPassword: false, hasFactor: false })).not.toContain("factorReset");
    // A missing field (older server) counts as false.
    expect(memberMenuValues({ hasPassword: false })).not.toContain("factorReset");
  });

  it("does not displace the password items", () => {
    const m = { hasPassword: true, identitySource: "oidc" as const, hasAnotherWayIn: true, hasFactor: true };
    expect(memberMenuValues(m)).toEqual(
      expect.arrayContaining(["password", "passwordRemove", "factorReset"]));
  });

  it("is still offered to a suspended member", () => {
    // Clearing a factor does not let a suspended member sign in.
    const m = { hasPassword: false, hasFactor: true, deactivatedAt: "2026-01-01T00:00:00Z", deactivationReason: "admin" as const };
    expect(memberMenuValues(m)).toContain("factorReset");
  });
});
