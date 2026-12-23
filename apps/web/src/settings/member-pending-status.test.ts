import { describe, it, expect } from "vitest";
import { memberStatusKeys, memberMenuValues } from "./member-status";

// "pending" (SCIM removal pending) is an extra mark on an otherwise active member. It is no separate state.
describe("memberStatusKeys pending mark", () => {
  it("is absent for an active member with nothing pending", () => {
    expect(memberStatusKeys({ identitySource: "oidc", hasPassword: false, deactivatedAt: null, pendingScimRemovalAt: null }))
      .toEqual(["idp"]);
  });
  it("is shown alongside the origin mark", () => {
    expect(memberStatusKeys({ identitySource: "oidc", hasPassword: false, deactivatedAt: null, pendingScimRemovalAt: "2026-09-01T00:00:00Z" }))
      .toEqual(["idp", "pending"]);
  });
  it("combines with all other marks", () => {
    expect(memberStatusKeys({ identitySource: "local", hasPassword: true, deactivatedAt: null, pendingScimRemovalAt: "2026-09-01T00:00:00Z" }))
      .toEqual(["local", "pending"]);
  });
  it("treats a missing pending field as not pending", () => {
    expect(memberStatusKeys({ identitySource: "oidc", hasPassword: false, deactivatedAt: null })).toEqual(["idp"]);
  });
});

describe("memberMenuValues with a pending member", () => {
  it("offers suspend as for any active member", () => {
    // A database CHECK constraint keeps deactivatedAt null for pending rows.
    expect(memberMenuValues({ hasPassword: false, hasAnotherWayIn: false, deactivatedAt: null }))
      .toContain("suspend");
  });
});
