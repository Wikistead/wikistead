// Authentication for collab rooms. One function handles every principal kind and derives authority
// from OpenFGA, never from documentName or the token's claims.
import {
  looksLikeGuestToken,
  verifyGuestToken,
  looksLikeMemberCollabToken,
  verifyMemberCollabToken,
  makeMemberVerifier,
} from "@wikistead/auth";
import { fgaClient, check, checkMemberAccess, isTenantMember } from "@wikistead/authz";
import { externalSubViolation } from "@wikistead/hooks";
import { pool, withTenant } from "./db.js";
import { readShareLinkExpiry } from "./guest-expiry.js";

// No lifetime here: verification reads the expiry from the token itself.
const guestCfg = { secret: process.env.GUEST_TOKEN_SECRET! };
const verifyMember = makeMemberVerifier({
  issuer: process.env.OIDC_ISSUER!,
  jwksUri: process.env.OIDC_JWKS_URI!,
});

export interface AuthResult {
  principal:
    // `via: "dev-token"` marks the non-production dev bypass (membership only, no page check).
    | { kind: "member"; tenantId: string; userId: string; groups: string[]; via?: "dev-token" }
    // `anonId` keys the per-guest connect rate limit. Metadata only, never used for authorization.
    // Older tokens do not carry it.
    | { kind: "guest"; tenantId: string; shareLinkId: string; capability: string; anonId?: string };
  readOnly: boolean;
  // Guests only: the share link's expires_at (epoch ms), or null for a permanent link.
  // guest-expiry.ts closes a connection that is still open at that time.
  expiresAt?: number | null;
}

// An ephemeral Excalidraw co-editing room is `t:<tenant>:p:<pageId>:x:<anchor>`: same page, never
// persisted, requires edit. Page ids contain no colons, so `:x:` is unambiguous. The ephemeral
// pattern is tried first because the page pattern's tail would match it too.
export function parseDocName(name: string): { tenantId: string; pageId: string; ephemeral: boolean } {
  const ex = /^t:(.+?):p:(.+?):x:.+$/.exec(name);
  if (ex) return { tenantId: ex[1], pageId: ex[2], ephemeral: true };
  const m = /^t:(.+?):p:(.+)$/.exec(name);
  if (!m) throw new Error(`bad document name: ${name}`);
  return { tenantId: m[1], pageId: m[2], ephemeral: false };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`forbidden: ${msg}`);
}

// Sent to the client (as `.reason`) when a valid credential is refused by the permission graph, so
// it can say "you no longer have access" instead of "your session ended". Bad or expired tokens keep
// the library's generic reason. The reason is the same whether the page exists or not.
export const ACCESS_DENIED_REASON = "access_denied";

function assertAccess(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Object.assign(new Error(`forbidden: ${msg}`), { reason: ACCESS_DENIED_REASON });
}

// Cached so the tenant claim comparison below does not add a query to every join.
const slugCache = new Map<string, string>();
async function tenantSlug(tenantId: string): Promise<string> {
  const hit = slugCache.get(tenantId);
  if (hit !== undefined) return hit;
  const [row] = await pool<{ slug: string }[]>`SELECT slug FROM tenants WHERE id = ${tenantId}`;
  const slug = row?.slug ?? "";
  if (slug) slugCache.set(tenantId, slug);
  return slug;
}

// A workspace in its removal grace period is read-only, over HTTP and here. Not cached: a stale
// answer would let an editor keep writing. A failed read throws, which rejects a connect and is
// retried on the next re-authorization pass.
export async function inRemovalWindow(tenantId: string): Promise<boolean> {
  const [row] = await pool<{ removing: boolean }[]>`
    SELECT deleted_at IS NOT NULL AS removing FROM tenants WHERE id = ${tenantId}`;
  return row?.removing ?? false;
}

// A seat paused by the plan, or a pending deletion of the member's own account. Neither changes OpenFGA,
// so both are read from the member row. No row is not a hold: membership through a group is valid without
// one. A failed read throws, which refuses a connect and keeps an open connection until the next pass.
async function memberIsHeld(tenantId: string, sub: string): Promise<boolean> {
  const [row] = await withTenant(tenantId, (sql) => sql<{ held: boolean }[]>`
    SELECT (deactivated_at IS NOT NULL OR deletion_requested_at IS NOT NULL) AS held
    FROM members WHERE tenant_id = ${tenantId} AND sub = ${sub}`);
  return row?.held ?? false;
}

export async function authenticate(args: { token: string; documentName: string }): Promise<AuthResult> {
  const result = await authenticatePrincipal(args);
  const { tenantId, ephemeral } = parseDocName(args.documentName);
  if (!result.readOnly && (await inRemovalWindow(tenantId))) {
    // An ephemeral room exists only to co-edit, so there is nothing read-only to admit.
    assert(!ephemeral, "workspace is scheduled for removal");
    return { ...result, readOnly: true };
  }
  return result;
}

async function authenticatePrincipal(args: { token: string; documentName: string }): Promise<AuthResult> {
  const { tenantId, pageId, ephemeral } = parseDocName(args.documentName);
  const token = args.token;

  // Members must belong to the room's tenant. The token's tenant claim is not enough: an OIDC token
  // from another tenant could otherwise join any public page's room and appear in presence.
  const asMember = async (userId: string, groups: string[], readOnly: boolean, via?: "dev-token"): Promise<AuthResult> => {
    assertAccess(await isTenantMember(fgaClient, userId, tenantId), "not a member of this tenant");
    assertAccess(!(await memberIsHeld(tenantId, userId)), "member is held");
    return { principal: { kind: "member", tenantId, userId, groups, ...(via ? { via } : {}) }, readOnly };
  };

  // Dev-only bypass (disabled in production at the env level).
  if (process.env.NODE_ENV !== "production" && token === "dev-token") {
    return asMember("dev-user", [], false, "dev-token");
  }

  if (looksLikeGuestToken(token)) {
    const c = await verifyGuestToken(guestCfg, token);
    assert(c.tenantId === tenantId, "tenant mismatch");
    // resource.id is not compared to pageId: a folder or space link reaches other pages through the
    // model, so the OpenFGA check below decides.
    if (c.resource.type !== "page" && c.resource.type !== "space") {
      assert(false, "unsupported resource");
    }
    const capability = c.capability;
    // Only edit links can write. View and comment guests join read-only (comments go through the
    // HTTP API). Ephemeral rooms require edit. Revoked or expired links fail this check.
    const needEdit = ephemeral || capability === "edit";
    const allowed = await check(
      fgaClient,
      `share_link:${c.shareLinkId}`,
      needEdit ? "edit" : "view",
      { type: "page", id: pageId },
      { current_time: new Date().toISOString() },
    );
    assertAccess(allowed, "share_link access denied or expired");
    if (ephemeral) assert(capability === "edit", "ephemeral room requires an edit link");
    return {
      principal: { kind: "guest", tenantId, shareLinkId: c.shareLinkId, capability, anonId: c.anonId },
      readOnly: capability !== "edit",
      expiresAt: await readShareLinkExpiry(tenantId, c.shareLinkId),
    };
  }

  // App-signed member token (browser BFF). Identity from the token, authority from OpenFGA.
  if (looksLikeMemberCollabToken(token)) {
    const c = await verifyMemberCollabToken(guestCfg, token);
    assert(c.tenantId === tenantId, "tenant mismatch");
    const access = await checkMemberAccess(fgaClient, c.sub, { type: "page", id: pageId });
    assertAccess(access !== null, "member has no access to this page");
    if (ephemeral) assert(!access.readOnly, "ephemeral room requires edit"); // co-editing = edit
    return asMember(c.sub, c.groups, access.readOnly);
  }

  // OIDC bearer member token. A tenant claim, if present, must match the room's tenant by id or slug
  // (as over HTTP). Membership is then checked.
  const m = await verifyMember(token);
  // An external sub with a reserved internal prefix (or invalid for OpenFGA) would impersonate
  // another principal. Refused with the same error as a non-member. The other token kinds are
  // minted by this server and need no such check.
  assertAccess(!externalSubViolation(m.sub), "not a member of this tenant");
  assert(!m.tenantId || m.tenantId === tenantId || m.tenantId === (await tenantSlug(tenantId)), "tenant mismatch");
  const access = await checkMemberAccess(fgaClient, m.sub, { type: "page", id: pageId });
  assertAccess(access !== null, "member has no access to this page");
  if (ephemeral) assert(!access.readOnly, "ephemeral room requires edit"); // co-editing = edit
  return asMember(m.sub, m.groups, access.readOnly);
}

// Re-authorization of an open connection (driven by reauth.ts).
//
// Hocuspocus authenticates only at connect. This asks the same questions as authenticate() for the
// principal on the connection's context and returns:
//   "keep":      access still holds;
//   "read-only": it was writable and lost only edit;
//   "close":     it may no longer be in the room.
// Never widens access. A failing OpenFGA call throws (an outage is not a denial). The caller keeps
// the connection and retries on the next pass.
export type Reauth = "keep" | "read-only" | "close";

export interface ReauthOptions {
  fga?: typeof fgaClient;
  // Per-pass memo (tenant + user): is this a member, and not held? A failed lookup is memoised as the rejected
  // promise, so all of that member's rooms are kept and retried next pass.
  membership?: Map<string, Promise<boolean>>;
}

export async function reauthorize(
  context: AuthResult,
  readOnlyNow: boolean,
  documentName: string,
  opts: ReauthOptions = {},
): Promise<Reauth> {
  const fga = opts.fga ?? fgaClient;
  const { tenantId, pageId, ephemeral } = parseDocName(documentName);
  const p = context.principal;
  if (p.tenantId !== tenantId) return "close";
  const page = { type: "page" as const, id: pageId };
  const verdict = await reauthorizePrincipal(fga, p, readOnlyNow, tenantId, page, ephemeral, opts);
  // A workspace entering its removal window turns writable connections read-only.
  if (verdict === "keep" && !readOnlyNow && (await inRemovalWindow(tenantId))) return ephemeral ? "close" : "read-only";
  return verdict;
}

async function reauthorizePrincipal(
  fga: typeof fgaClient,
  p: AuthResult["principal"],
  readOnlyNow: boolean,
  tenantId: string,
  page: { type: "page"; id: string },
  ephemeral: boolean,
  opts: ReauthOptions,
): Promise<Reauth> {

  if (p.kind === "guest") {
    const may = (capability: "edit" | "view") =>
      check(fga, `share_link:${p.shareLinkId}`, capability, page, { current_time: new Date().toISOString() });
    if (readOnlyNow) return (await may("view")) ? "keep" : "close";
    if (await may("edit")) return "keep";
    if (ephemeral) return "close"; // the ephemeral room requires edit
    return (await may("view")) ? "read-only" : "close";
  }

  // Member: tenant membership and holds first, as in authenticate().
  const memberKey = `${tenantId}\u0000${p.userId}`;
  let isMember = opts.membership?.get(memberKey);
  if (!isMember) {
    isMember = isTenantMember(fga, p.userId, tenantId).then(async (yes) => yes && !(await memberIsHeld(tenantId, p.userId)));
    opts.membership?.set(memberKey, isMember);
  }
  if (!(await isMember)) return "close";
  // The dev-token bypass is admitted on membership alone, so it is kept on the same terms.
  if (p.via === "dev-token" && process.env.NODE_ENV !== "production") return "keep";
  // An errored batch item means "could not answer", so keep the connection and retry.
  const access = await checkMemberAccess(fga, p.userId, page, { onItemError: "throw" });
  if (access === null) return "close";
  if (access.readOnly && !readOnlyNow) return ephemeral ? "close" : "read-only";
  return "keep";
}
