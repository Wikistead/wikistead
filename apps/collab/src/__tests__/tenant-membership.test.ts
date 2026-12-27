import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { generateKeyPair, exportJWK, SignJWT, type KeyLike } from "jose";
import { mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from "@wikistead/authz";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
const PAGE = "collab-membership-public";
const SPACE = "collab-membership-space";
const DOC = `t:tenant_dev:p:${PAGE}`;
const OUTSIDER = "collab-membership-outsider"; // a valid login that belongs to no tenant here

// The outsider may edit the page, so only tenant membership can refuse them.
const TUPLES = [
  { user: "tenant:tenant_dev", relation: "tenant", object: `space:${SPACE}` },
  { user: `space:${SPACE}`, relation: "space", object: `page:${PAGE}` },
  { user: "user:*", relation: "published", object: `page:${PAGE}` },
  { user: "share_link:*", relation: "published", object: `page:${PAGE}` },
  { user: `user:${OUTSIDER}`, relation: "edit_direct", object: `page:${PAGE}` },
];

let jwks: { url: string; mint: (sub: string, claims?: Record<string, unknown>) => Promise<string>; close: () => Promise<void> };
let authenticate: typeof import("../authenticate.js").authenticate;

async function startJwksIssuer(issuerUrl: string) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  Object.assign(jwk, { kid: "collab-membership", alg: "RS256", use: "sig" });
  const server: Server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/jwks`,
    mint: (sub: string, claims: Record<string, unknown> = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "collab-membership" })
        .setIssuer(issuerUrl).setSubject(sub).setIssuedAt().setExpirationTime("5m")
        .sign(privateKey as KeyLike),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

beforeAll(async () => {
  const issuer = "https://idp.collab-membership.test/";
  jwks = await startJwksIssuer(issuer);
  process.env.OIDC_ISSUER = issuer;
  process.env.OIDC_JWKS_URI = jwks.url;
  // imported after the env is set: the verifier is built at module load
  ({ authenticate } = await import("../authenticate.js"));
  for (const t of TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {});
  await writeTuples(fgaClient, TUPLES);
});

afterAll(async () => {
  await deleteObjectTuples(fgaClient, `page:${PAGE}`).catch(() => {});
  await deleteObjectTuples(fgaClient, `space:${SPACE}`).catch(() => {});
  await deleteTuples(fgaClient, [{ user: `user:${OUTSIDER}`, relation: "member", object: "tenant:tenant_dev" }]).catch(() => {});
  await jwks.close();
});

describe("collab room membership", () => {
  it("refuses an OIDC bearer from outside the tenant, even one who may edit the page", async () => {
    const token = await jwks.mint(OUTSIDER);
    await expect(authenticate({ token, documentName: DOC })).rejects.toThrow(/not a member/);
  });

  it("admits the same subject once they are a member", async () => {
    await writeTuples(fgaClient, [{ user: `user:${OUTSIDER}`, relation: "member", object: "tenant:tenant_dev" }]);
    const r = await authenticate({ token: await jwks.mint(OUTSIDER), documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "member", tenantId: "tenant_dev", userId: OUTSIDER });
    expect(r.readOnly).toBe(false);
  });

  it("accepts a tenant claim naming the tenant by slug, as HTTP does", async () => {
    await writeTuples(fgaClient, [{ user: `user:${OUTSIDER}`, relation: "member", object: "tenant:tenant_dev" }]).catch(() => {});
    const bySlug = await jwks.mint(OUTSIDER, { tenant: "dev" });
    const r = await authenticate({ token: bySlug, documentName: DOC });
    expect(r.principal).toMatchObject({ kind: "member", userId: OUTSIDER });
    // a claim naming another tenant is still refused
    await expect(authenticate({ token: await jwks.mint(OUTSIDER, { tenant: "somewhere-else" }), documentName: DOC }))
      .rejects.toThrow(/tenant mismatch/);
  });

  it("refuses a member-collab token whose subject has since been removed", async () => {
    const token = await mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: OUTSIDER, groups: [] });
    await deleteTuples(fgaClient, [{ user: `user:${OUTSIDER}`, relation: "member", object: "tenant:tenant_dev" }]);
    await expect(authenticate({ token, documentName: DOC }), "checked per join, not at token expiry").rejects.toThrow(/not a member/);
  });
});

// The reserved sub is a tenant member and the page is public, so only the reserved-prefix check refuses it.
describe("reserved subs on the collab bearer path", () => {
  const RESERVED = "wc00000000_collab-intruder";
  it("refuses a reserved-prefix bearer sub even when it is a member", async () => {
    await writeTuples(fgaClient, [{ user: `user:${RESERVED}`, relation: "member", object: "tenant:tenant_dev" }]);
    try {
      await expect(authenticate({ token: await jwks.mint(RESERVED), documentName: DOC }))
        .rejects.toThrow(/not a member/);
    } finally {
      await deleteTuples(fgaClient, [{ user: `user:${RESERVED}`, relation: "member", object: "tenant:tenant_dev" }]).catch(() => {});
    }
  });
});
