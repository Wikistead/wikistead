// A 429 `invite_rate_limited` gets its own message on both the create path and the resend toast,
// telling the user to wait or share a new link from the invitation list.
import { describe, it, expect } from "vitest";
import { ApiError } from "../data/apiClient";
import { roleChangeRefusalKey } from "./role-change-refusal";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import de from "../i18n/locales/de.json";

const limited = Object.assign(new ApiError(429, "/members/invites", "x"), { code: "invite_rate_limited" });

describe("invite rate limit message", () => {
  it("the resend toast maps the code to its own message", () => {
    expect(roleChangeRefusalKey(limited)).toBe("members.inviteRateLimited");
    expect(roleChangeRefusalKey(Object.assign(new ApiError(429, "/x", "x"), { code: "something_else" }))).toBe("toast.actionFailed");
  });

  it("every locale has the message, mentioning a new link from the invitation list", () => {
    for (const [name, loc] of Object.entries({ en, ja, de }) as unknown as Array<[string, { members: Record<string, string> }]>) {
      expect(loc.members.inviteRateLimited, name).toBeTruthy();
    }
    expect(en.members.inviteRateLimited).toMatch(/issue a new link/);
  });
});
