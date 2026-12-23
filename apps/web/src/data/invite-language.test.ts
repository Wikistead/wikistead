// Both ways an invitation leaves the app carry the language of the screen it leaves from.
import { describe, it, expect, vi, afterEach } from "vitest";
import i18n from "../i18n";
import { createInvite, reissueInvite } from "./membersApi";

afterEach(async () => { vi.unstubAllGlobals(); await i18n.changeLanguage("en"); });

describe("an invitation request", () => {
  it("says which language the inviter is reading", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ inviteUrl: null, emailed: true }), { status: 201, headers: { "content-type": "application/json" } });
    }));
    await i18n.changeLanguage("ja");
    await createInvite("t", { email: "a@x.test", role: "member" });
    await reissueInvite("t", "id", { email: true });
    expect(bodies).toEqual([{ email: "a@x.test", role: "member", language: "ja" }, { email: true, language: "ja" }]);
  });
});
