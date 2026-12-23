// Each 409 from a member write maps to its own message (e.g. `login_lockout` is not reported as
// "last admin"), and the members screen reports it as a toast.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ApiError } from "../data/apiClient";
import { roleChangeRefusalKey } from "./role-change-refusal";
import { expectTranslatedToJapanese } from "../test/translated";

const SRC_ROOT = resolve(import.meta.dirname, "..");
const refuse = (code: string, status = 409) => Object.assign(new ApiError(status, "/members/x", code), { code });

describe("each refusal of a member write has its own message", () => {
  it("the four 409s map to four messages", () => {
    const keys = ["last_admin", "last_direct_admin", "login_lockout", "confirm_required"]
      .map((c) => roleChangeRefusalKey(refuse(c)));
    expect(new Set(keys).size, `duplicate messages: ${keys.join(", ")}`).toBe(4);
  });

  it("the lockout refusal is not reported as the last-admin refusal", () => {
    // Administrators remain. What is missing is one who can sign in.
    expect(roleChangeRefusalKey(refuse("login_lockout"))).not.toBe("members.lastAdmin");
    expect(roleChangeRefusalKey(refuse("login_lockout"))).toBe("members.lockoutRefused");
  });

  it("an unmapped 409 falls back to the generic failure, not the last-admin message", () => {
    for (const code of ["seat_limit", "self_suspend", "not_your_suspension", "some_code_from_2027"]) {
      expect(roleChangeRefusalKey(refuse(code)), `unmapped ${code}`).toBe("toast.actionFailed");
    }
  });

  it("a suspended member's refusal says so, and a non-API failure stays generic", () => {
    expect(roleChangeRefusalKey(refuse("member_suspended"))).toBe("members.suspendedRoleChange");
    expect(roleChangeRefusalKey(new TypeError("network"))).toBe("toast.actionFailed");
    expect(roleChangeRefusalKey(undefined)).toBe("toast.actionFailed");
  });

  it("every message key exists in both locales and is translated", () => {
    const codes = ["last_admin", "last_direct_admin", "login_lockout", "confirm_required", "member_suspended", "whatever"];
    expectTranslatedToJapanese(codes.map((code) => roleChangeRefusalKey(refuse(code))));
  });

  it("the lockout message points to adding a way to sign in", () => {
    const en = JSON.parse(readFileSync(resolve(SRC_ROOT, "i18n/locales/en.json"), "utf8")) as Record<string, Record<string, string>>;
    expect(en.members!.lockoutRefused.toLowerCase()).toContain("sign in");
    expect(en.members!.lockoutRefused.toLowerCase()).toContain("way in");
  });
});
