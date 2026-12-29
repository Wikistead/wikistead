// Token minting and verification.
// Every token here is signed by this deployment. An identity provider's token is only ever read inside a
// sign-in, never accepted as a bearer.
// Guests get short-lived, app-signed share tokens. Guests are never OIDC accounts,
// tenant members or billing seats. Revocation deletes the share_link tuple.

import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { createHmac, randomBytes } from "node:crypto";
import type { GuestTokenClaims, Principal, Capability, ResourceRef } from "@wikistead/types";

const enc = new TextEncoder();

// Pseudonymous per-session id for an anonymous editor: `anon:` + 12 hex chars of
// HMAC-SHA256(secret, random nonce). Derived from no personal data or IP, so it cannot be
// reversed or enumerated. 48 bits is enough to avoid collisions within a tenant's guest sessions.
export function deriveAnonId(secret: string): string {
  const digest = createHmac("sha256", secret).update(randomBytes(16)).digest("hex");
  return `anon:${digest.slice(0, 12)}`;
}

/**
 * Config for verifying a token: only the signing secret. The expiry comes from the token itself,
 * so verifiers deliberately cannot be given a lifetime.
 */
export interface TokenSecret {
  secret: string;
}

/** Config for minting a token: the secret and the token lifetime. */
export interface GuestTokenConfig extends TokenSecret {
  ttlSeconds: number;
}

// A token can come from anybody, so it is measured before it is taken apart. The largest one we issue names a
// member's 100 groups with 200 characters each, which takes about 80 KB when every character needs three bytes.
const MAX_TOKEN = 128 * 1024;
const MAX_TOKEN_HEADER = 200;

/** The `typ` of a token of the right shape: three parts, of which the first is short. */
function tokenType(token: string): string | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN) return null;
  const header = token.indexOf(".");
  const payload = token.indexOf(".", header + 1);
  if (header < 1 || header > MAX_TOKEN_HEADER || payload < 0 || token.indexOf(".", payload + 1) >= 0) return null;
  try {
    return (JSON.parse(Buffer.from(token.slice(0, header), "base64url").toString()) as { typ?: string } | null)?.typ ?? null;
  } catch {
    return null;
  }
}

async function verifyToken(cfg: TokenSecret, token: string, typ: string): Promise<JWTPayload> {
  if (tokenType(token) !== typ) throw new Error("forbidden: not a valid token");
  return (await jwtVerify(token, enc.encode(cfg.secret), { typ })).payload;
}

/** Mint a short-lived guest token bound to a single share link + resource. */
export async function mintGuestToken(
  cfg: GuestTokenConfig,
  // A refresh passes the existing `anonId` and `ses` (session start) so the pseudonym stays stable
  // and the twelve-hour session limit counts from the first entry. A fresh exchange omits both.
  args: { tenantId: string; shareLinkId: string; resource: ResourceRef; capability: Capability; anonId?: string; ses?: number },
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: args.tenantId,
    shareLinkId: args.shareLinkId,
    resource: args.resource,
    capability: args.capability,
    anonId: args.anonId ?? deriveAnonId(cfg.secret),
    ses: args.ses ?? now,
  })
    .setProtectedHeader({ alg: "HS256", typ: "guest+jwt" })
    .setIssuedAt(now)
    .setExpirationTime(now + cfg.ttlSeconds)
    .sign(enc.encode(cfg.secret));
}

export async function verifyGuestToken(cfg: TokenSecret, token: string): Promise<GuestTokenClaims> {
  const payload = await verifyToken(cfg, token, "guest+jwt");
  // Structural validation only. The capability is re-checked against OpenFGA.
  return payload as unknown as GuestTokenClaims;
}

// ── Member collab tokens ────────────────────────────────────────────────────
// The API authenticates browsers with a session cookie, but the collab WebSocket needs a
// token. The API mints a short-lived member token from the session, and collab verifies it and
// checks document access in OpenFGA. Uses the guest signing secret with a distinct typ.
export interface MemberCollabClaims {
  tenantId: string;
  sub: string;
  groups: string[];
}

export async function mintMemberCollabToken(
  cfg: GuestTokenConfig,
  args: { tenantId: string; sub: string; groups: string[] },
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: args.tenantId, sub: args.sub, groups: args.groups })
    .setProtectedHeader({ alg: "HS256", typ: "member+jwt" })
    .setIssuedAt(now)
    .setExpirationTime(now + cfg.ttlSeconds)
    .sign(enc.encode(cfg.secret));
}

export async function verifyMemberCollabToken(cfg: TokenSecret, token: string): Promise<MemberCollabClaims> {
  const payload = await verifyToken(cfg, token, "member+jwt");
  return payload as unknown as MemberCollabClaims;
}

export function looksLikeMemberCollabToken(token: string): boolean {
  return tokenType(token) === "member+jwt";
}

// ── MCP access tokens ──────────────────────────────────────────────────────
// Minted by the OAuth 2.1 token endpoint. Carries identity only; /mcp tools check access in
// OpenFGA per request. The `tenantId` claim must match the Host-resolved tenant.
export interface McpAccessClaims {
  tenantId: string;
  sub: string;
  scopes: string[];
  // Lets tools such as search honour group grants without a reverse lookup.
  groups: string[];
  // OAuth client and refresh family, so disconnecting an app revokes its tokens at once. Optional
  // when reading older tokens. The request authenticator refuses tokens without them.
  clientId?: string;
  familyId?: string;
}

export async function mintMcpAccessToken(
  cfg: GuestTokenConfig,
  args: { tenantId: string; sub: string; scopes: string[]; groups: string[]; clientId: string; familyId: string },
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: args.tenantId, sub: args.sub, scopes: args.scopes, groups: args.groups, clientId: args.clientId, familyId: args.familyId })
    .setProtectedHeader({ alg: "HS256", typ: "mcp+jwt" })
    .setIssuedAt(now)
    .setExpirationTime(now + cfg.ttlSeconds)
    .sign(enc.encode(cfg.secret));
}

export async function verifyMcpAccessToken(cfg: TokenSecret, token: string): Promise<McpAccessClaims> {
  const payload = await verifyToken(cfg, token, "mcp+jwt");
  return payload as unknown as McpAccessClaims;
}

// ── Email unsubscribe tokens ────────────────────────────────────────────────
// Carried by the emailed unsubscribe link. Bound to one tenant, member and preference. The route
// returns 404 when the claim does not match the Host-resolved tenant. Its own typ keeps it from
// being accepted by any other verifier. GET confirms, POST applies (RFC 8058 one-click).
export interface UnsubTokenClaims {
  tenantId: string;
  sub: string;
  action: "immediate" | "digest";
}

export async function mintUnsubToken(
  cfg: GuestTokenConfig,
  args: { tenantId: string; sub: string; action: "immediate" | "digest" },
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: args.tenantId, sub: args.sub, action: args.action })
    .setProtectedHeader({ alg: "HS256", typ: "unsub+jwt" })
    .setIssuedAt(now)
    .setExpirationTime(now + cfg.ttlSeconds)
    .sign(enc.encode(cfg.secret));
}

export async function verifyUnsubToken(cfg: TokenSecret, token: string): Promise<UnsubTokenClaims> {
  const payload = await verifyToken(cfg, token, "unsub+jwt");
  return payload as unknown as UnsubTokenClaims;
}

/** Best-effort discriminator so a single endpoint can accept both token kinds. */
export function looksLikeGuestToken(token: string): boolean {
  return tokenType(token) === "guest+jwt";
}

export type { Principal };

export { assertRuntimeRoleRestricted, PrivilegedRuntimeRoleError, type RoleProbeSql } from "./runtime-role.js";
