// Two confirmations: closing the last way in (`confirm_required`) and deleting a connection that would
// strand members (`members_stranded`). `confirmationNeededFor` routes between them, and is tested against the
// shapes login-methods.ts and admin-connections.ts send.
import { describe, it, expect } from "vitest";
import { confirmationNeededFor, CONFIRM_COPY } from "./AdminSignInMethodsSection";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("confirmationNeededFor distinguishes last-way-in from members-stranded", () => {
  it("the last-way-in response opens lastWayIn, naming the method", () => {
    expect(confirmationNeededFor({ code: "confirm_required", remainingKind: "oidc" }))
      .toEqual({ kind: "lastWayIn", door: "oidc" });
  });

  it("the members-stranded response opens membersStranded, naming the subs", () => {
    expect(confirmationNeededFor({ code: "members_stranded", strandedSubs: ["sub-a", "sub-b"] }))
      .toEqual({ kind: "membersStranded", subs: ["sub-a", "sub-b"] });
  });

  // Routing is by code alone, never by which fields are present.
  it("ignores strandedSubs on a last-way-in response", () => {
    const lastWayInWithStrandedSubs = { code: "confirm_required", remainingKind: "platform", strandedSubs: ["sub-a"] };
    expect(confirmationNeededFor(lastWayInWithStrandedSubs)).toEqual({ kind: "lastWayIn", door: "platform" });
  });

  it("ignores remainingKind on a stranded response", () => {
    const strandedWithRemainingKind = { code: "members_stranded", remainingKind: "oidc", strandedSubs: ["sub-a"] };
    expect(confirmationNeededFor(strandedWithRemainingKind)).toEqual({ kind: "membersStranded", subs: ["sub-a"] });
  });

  it("an unrelated or absent code opens neither", () => {
    expect(confirmationNeededFor({ code: "login_lockout" })).toBeNull();
    expect(confirmationNeededFor({})).toBeNull();
    expect(confirmationNeededFor(null)).toBeNull();
  });

  it("a missing remainingKind or strandedSubs falls back to empty", () => {
    expect(confirmationNeededFor({ code: "confirm_required" })).toEqual({ kind: "lastWayIn", door: "" });
    expect(confirmationNeededFor({ code: "members_stranded" })).toEqual({ kind: "membersStranded", subs: [] });
  });
});

describe("the members-stranded dialog is wired and named, like the last-way-in one", () => {
  it("CONFIRM_COPY registers the dialog", () => {
    expect(CONFIRM_COPY.membersStranded).toEqual({
      title: "adminConnections.confirmStrandedTitle",
      message: "adminConnections.confirmStrandedBody",
    });
  });

  it("both locales carry the new copy, with the {{names}} interpolation", () => {
    for (const [lng, loc] of [["en", en], ["ja", ja]] as const) {
      expect(loc.adminConnections?.confirmStrandedTitle, `${lng}: title`).toBeTruthy();
      const body = loc.adminConnections?.confirmStrandedBody;
      expect(body, `${lng}: body`).toBeTruthy();
      expect(body, `${lng}: must interpolate the stranded members' names`).toContain("{{names}}");
    }
  });
});
