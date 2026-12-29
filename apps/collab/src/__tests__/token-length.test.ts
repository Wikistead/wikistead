import { describe, expect, it } from "vitest";
import { isExpectedRefusal } from "../hook-capture.js";
import {
  looksLikeGuestToken, looksLikeMemberCollabToken, mintGuestToken, mintMcpAccessToken, mintMemberCollabToken, mintUnsubToken,
  verifyGuestToken, verifyMcpAccessToken, verifyMemberCollabToken, verifyUnsubToken,
} from "@wikistead/auth";

const cfg = { secret: "a-secret-for-this-test-only", ttlSeconds: 60 };
const verifiers = [verifyGuestToken, verifyMcpAccessToken, verifyMemberCollabToken, verifyUnsubToken];
const headerOf = (typ: string) => Buffer.from(JSON.stringify({ alg: "HS256", typ })).toString("base64url");
const MB = 1024 * 1024;

describe("a token from somebody who has not signed in", () => {
  it("is refused without taking a large one apart", async () => {
    const tokens = [
      ".".repeat(16 * MB),
      `${headerOf("guest+jwt")}${".".repeat(16 * MB)}`,
      `${headerOf("member+jwt")}.${"a".repeat(16 * MB)}.a`,
      `${"a".repeat(16 * MB)}.a.a`,
    ];
    const started = performance.now();
    for (const token of tokens) {
      expect(looksLikeGuestToken(token)).toBe(false);
      expect(looksLikeMemberCollabToken(token)).toBe(false);
      for (const verify of verifiers) await expect(verify(cfg, token)).rejects.toThrow();
    }
    expect(performance.now() - started).toBeLessThan(300);
  });

  it("must have three parts", async () => {
    const token = await mintGuestToken(cfg, { tenantId: "t", shareLinkId: "l", resource: { type: "page", id: "p" }, capability: "edit" });
    for (const bad of ["", ".", "..", token.slice(0, token.lastIndexOf(".")), `${token}.a`, `.${token}`]) {
      expect(looksLikeGuestToken(bad), bad).toBe(false);
      expect(isExpectedRefusal(await verifyGuestToken(cfg, bad).catch((e: unknown) => e)), "not reported as a failure of the server").toBe(true);
    }
  });
});

describe("the tokens we issue", () => {
  // As many groups as a sign-in keeps, in a script that takes three bytes per character.
  const groups = Array.from({ length: 100 }, (_, i) => `${i}`.padEnd(200, "組"));
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const sub = "s".repeat(507);

  it("are accepted with the most groups a member can have", async () => {
    const member = await mintMemberCollabToken(cfg, { tenantId, sub, groups });
    expect(looksLikeMemberCollabToken(member)).toBe(true);
    expect(looksLikeGuestToken(member)).toBe(false);
    expect((await verifyMemberCollabToken(cfg, member)).groups).toEqual(groups);
    const mcp = await mintMcpAccessToken(cfg, { tenantId, sub, scopes: ["read", "write"], groups, clientId: "c".repeat(200), familyId: tenantId });
    expect((await verifyMcpAccessToken(cfg, mcp)).groups).toEqual(groups);
  });

  it("are accepted by their own reader only", async () => {
    const tokens = [
      await mintGuestToken(cfg, { tenantId, shareLinkId: tenantId, resource: { type: "page", id: tenantId }, capability: "edit" }),
      await mintMcpAccessToken(cfg, { tenantId, sub, scopes: [], groups: [], clientId: "c", familyId: "f" }),
      await mintMemberCollabToken(cfg, { tenantId, sub, groups: [] }),
      await mintUnsubToken(cfg, { tenantId, sub, action: "digest" } as Parameters<typeof mintUnsubToken>[1]),
    ];
    for (const [i, token] of tokens.entries()) {
      for (const [j, verify] of verifiers.entries()) {
        if (i === j) await expect(verify(cfg, token)).resolves.toMatchObject({ tenantId });
        else await expect(verify(cfg, token)).rejects.toThrow();
      }
    }
  });
});
